#!/bin/bash

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_DIR"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  GREEN='\033[38;5;84m'; YELLOW='\033[38;5;220m'; RESET='\033[0m'
else
  GREEN=''; YELLOW=''; RESET=''
fi

ok()   { printf "%b● %-10s%b %s\n" "$GREEN" "runner" "$RESET" "$1"; }
warn() { printf "%b▲ %-10s%b %s\n" "$YELLOW" "runner" "$RESET" "$1"; }

export ZALO_TG_RUNNER=1

while true; do
  if [ ! -f dist/index.js ]; then
    warn "dist missing · building"
    npm run build || exit 1
  fi
  # Keep stdin/TTY attached to Node while ignoring Ctrl+C in the wrapper loop
  # until Node finishes closing MTProto sockets and restoring the terminal screen.
  trap 'SIGNALLED=1' INT TERM
  SIGNALLED=0
  node --disable-warning=DEP0205 dist/index.js
  EXIT_CODE=$?
  trap - INT TERM
  # Safety net: restore TTY echo & canonical mode even if Node was killed abruptly
  if [ -t 0 ]; then
    stty echo icanon >/dev/null 2>&1 || true
  fi

  if [ "$SIGNALLED" = "1" ] && [ "$EXIT_CODE" -ne 42 ] && [ "$EXIT_CODE" -ne 43 ]; then
    warn "bridge exited with code $EXIT_CODE · stopping"
    break
  fi

  if [ "$EXIT_CODE" = "43" ]; then
    warn "restart requested (code 43)"
    continue
  fi

  if [ "$EXIT_CODE" = "42" ]; then
    BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
    [ "$BRANCH" = "HEAD" ] && BRANCH="main"
    warn "update requested (code 42 · branch $BRANCH)"

    warn "updating · git pull --rebase --autostash origin $BRANCH"
    git pull --rebase --autostash origin "$BRANCH"
    if [ $? -ne 0 ]; then
      warn "git pull failed · update aborted"
      exit 1
    fi

    warn "updating · installing dependencies"
    npm install --production=false
    if [ $? -ne 0 ]; then
      warn "npm install failed · update aborted"
      exit 1
    fi

    warn "updating · building application"
    npm run build
    if [ $? -ne 0 ]; then
      warn "build failed · update aborted"
      exit 1
    fi

    ok "update complete · restarting"
    continue
  fi

  warn "bridge exited with code $EXIT_CODE · stopping"
  break
done
