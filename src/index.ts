import { getZaloApi, resetZaloApi } from './zalo/client.js';
import { CloseReason, ThreadType } from 'zca-js';
import { setupZaloHandler } from './zalo/handler.js';
import {
  getBotClient,
  startBotClient,
  stopBotClient,
  syncBotCommands,
} from './telegram/botClient.js';
import { setupTelegramHandler } from './telegram/handler.js';
import { sendHtmlText } from './telegram/mediaSender.js';
import { initUserClient, stopUserClient } from './telegram/userClient.js';
import { config } from './config.js';
import { startUpdateChecker } from './updater.js';
import { store, userCache } from './store.js';
import { registerShutdownHandler, requestShutdown } from './lifecycle.js';
import { terminal } from './utils/terminal.js';

// ── Global safety net — prevent unhandled rejections from crashing ────────────
process.on('unhandledRejection', (reason) => {
  console.error('[Boot] Unhandled rejection (ignored):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Boot] Uncaught exception:', err);
  void requestShutdown('Uncaught exception', 43);
});

// ── Module-level ref to Telegram handler's API setter (used by reconnect) ──────
let _setZaloApi: ((api: Awaited<ReturnType<typeof getZaloApi>>) => void) | null = null;
let _reconnectInProgress = false;
let _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let _activeZaloApi: Awaited<ReturnType<typeof getZaloApi>> | null = null;
let _bridgeReadyAnnounced = false;

/** Best-effort italic notification to the bridge Telegram supergroup. */
function notifyBridgeGroup(htmlText: string): void {
  const formatted = /^\s*<i>[\s\S]*<\/i>\s*$/i.test(htmlText) ? htmlText : `<i>${htmlText}</i>`;
  void sendHtmlText(getBotClient(), config.telegram.groupId, formatted).catch(() => undefined);
}

// ── Boot Zalo (also used when /login swaps in a fresh API) ───────────────────

async function pruneLeftGroupTopics(api: Awaited<ReturnType<typeof getZaloApi>>): Promise<void> {
  try {
    const groups = await api.getAllGroups() as { gridVerMap?: Record<string, string> } | undefined;
    const activeGroupIds = new Set(Object.keys(groups?.gridVerMap ?? {}));
    const removed: string[] = [];
    for (const entry of store.all()) {
      if (entry.type === 1 && !activeGroupIds.has(entry.zaloId)) {
        store.remove(entry.topicId);
        removed.push(`${entry.name} (${entry.zaloId})`);
      }
    }
    if (removed.length > 0) {
      terminal.status('topics', `pruned ${removed.length} stale mapping(s)`, 'warn');
    }
  } catch (err) {
    console.warn('[Boot] Could not prune stale group topics:', err);
  }
}

async function startZalo(
  api: Awaited<ReturnType<typeof getZaloApi>>,
  isReconnect = false,
): Promise<void> {
  _activeZaloApi = api;
  if (!isReconnect) void pruneLeftGroupTopics(api);
  await setupZaloHandler(api);
  if (isReconnect) {
    api.listener.once('connected', () => {
      try {
        // Recover recent gap after disconnect (messages + reactions in both DM/group).
        api.listener.requestOldMessages(ThreadType.User);
        api.listener.requestOldMessages(ThreadType.Group);
        api.listener.requestOldReactions(ThreadType.User);
        api.listener.requestOldReactions(ThreadType.Group);
        terminal.status('sync', 'catch-up requested after reconnect', 'info');
      } catch (err) {
        console.warn('[Boot] Failed to request catch-up sync:', err);
      }
    });
  }
  api.listener.start();
  terminal.status('zalo', `listener ${isReconnect ? 're' : ''}started`, 'success');
  if (!_bridgeReadyAnnounced) {
    _bridgeReadyAnnounced = true;
    terminal.status('bridge', 'ready · forwarding active', 'success');
    terminal.section('LIVE ACTIVITY');
  }

  const scheduleReconnect = (delayMs: number): void => {
    if (_reconnectTimer || _reconnectInProgress) return;
    _reconnectTimer = setTimeout(() => {
      _reconnectTimer = null;
      void (async () => {
        if (_reconnectInProgress) return;
        _reconnectInProgress = true;
        try {
          resetZaloApi();
          const newApi = await getZaloApi();
          _setZaloApi?.(newApi);
          await startZalo(newApi, true);
          notifyBridgeGroup('✅ Zalo đã kết nối lại và đang đồng bộ lại tin gần đây.');
          terminal.status('zalo', 'reconnected and syncing', 'success');
        } catch (err) {
          console.error('[Boot] Zalo reconnect failed:', err);
          notifyBridgeGroup('⚠️ Kết nối lại Zalo thất bại. Hãy dùng <b>/login</b> để đăng nhập lại.');
        } finally {
          _reconnectInProgress = false;
        }
      })();
    }, delayMs);
  };

  // Auto-reconnect only on closings that are safe to recover automatically.
  api.listener.once('disconnected', (code: CloseReason, reason: string) => {
    if (code === CloseReason.ManualClosure) return;
    if (code === CloseReason.DuplicateConnection) {
      console.warn(`[Boot] Zalo disconnected: duplicate connection (code=${code}, reason=${reason})`);
      notifyBridgeGroup(
        '⚠️ Zalo bị ngắt do đăng nhập trùng phiên (duplicate connection). Đóng phiên Zalo Web/PC khác rồi dùng <b>/login</b> nếu cần.',
      );
      return;
    }
    if (code === CloseReason.KickConnection) {
      console.warn(`[Boot] Zalo disconnected: kicked connection (code=${code}, reason=${reason})`);
      notifyBridgeGroup(
        '⚠️ Zalo đã ngắt phiên bridge (kick connection). Vui lòng đăng nhập lại bằng <b>/login</b>.',
      );
      return;
    }
    console.warn(`[Boot] Zalo disconnected (code=${code}, reason=${reason}), reconnecting in 5 s…`);
    notifyBridgeGroup('⚠️ Zalo bị ngắt kết nối, đang thử kết nối lại…');
    scheduleReconnect(5_000);
  });
}

async function main(): Promise<void> {
  await terminal.intro('1.0.0');
  terminal.installConsoleTheme();
  terminal.section('STARTUP');
  terminal.status('runtime', `${process.version} · pid ${process.pid}`, 'muted');
  terminal.status('cache', `${userCache.stats().users} users · ${store.all().length} topics restored`, 'muted');

  // ── Wire up Telegram mtcute Dispatcher BEFORE connecting ──────────────────
  const setZaloApi = setupTelegramHandler(null, async (newApi) => {
    await startZalo(newApi, true);
  });
  _setZaloApi = setZaloApi;

  // ── Graceful shutdown/restart shared by signals, commands and connection ─
  registerShutdownHandler(async (reason, exitCode) => {
    const outro = terminal.shutdown(`${reason} · exit ${exitCode}`);
    if (_reconnectTimer) {
      clearTimeout(_reconnectTimer);
      _reconnectTimer = null;
    }
    try { _activeZaloApi?.listener.stop(); } catch { /* ignore */ }
    // Bound MTProto disconnect + debounced cache persistence so a stuck socket
    // or pending FloodWait can never stall shutdown past 2.5 s.
    await Promise.race([
      Promise.allSettled([
        stopBotClient(),
        stopUserClient(),
        new Promise((r) => setTimeout(r, 1500)),
      ]),
      new Promise((r) => setTimeout(r, 2500)),
    ]);
    await Promise.race([outro, new Promise((r) => setTimeout(r, 2000))]);
    process.exit(exitCode);
  });

  // Keep handlers attached across repeated Ctrl+C / SIGTERM so a second signal
  // during async drain cannot terminate Node with exit code 130 mid-cleanup.
  process.on('SIGINT',  () => { void requestShutdown('Received SIGINT', 0); });
  process.on('SIGTERM', () => { void requestShutdown('Received SIGTERM', 0); });

  terminal.status('bridge', 'starting services…', 'info');

  // ── Start unified mtcute MTProto bot client ──────────────────────────────
  try {
    await startBotClient();
    terminal.status('telegram', 'MTProto connected', 'success');
  } catch (err) {
    console.error('[Boot] Telegram client startup failed:', err);
    void requestShutdown('Telegram startup failure', 43);
    return;
  }

  // Sync slash command menu & start update checker once bot client is online
  void syncBotCommands()
    .then(() => terminal.status('commands', 'menu synchronized', 'success'))
    .catch((err: unknown) => console.warn('[Boot] Failed to sync Telegram commands:', err));

  startUpdateChecker();

  // ── Launch mtcute User-bot (if configured in .env) ───────────────────────
  try {
    await initUserClient();
  } catch (err) {
    console.warn('[Boot] Khởi động User-bot thất bại (bỏ qua):', err);
  }

  // ── Attempt Zalo login in background ─────────────────────────────────────
  // If credentials.json exists → connects automatically and updates currentApi.
  // If not → notifies the user to run /login.
  getZaloApi()
    .then(async (api) => {
      setZaloApi(api);
      await startZalo(api);
    })
    .catch((err: unknown) => {
      console.warn('[Boot] Zalo auto-login failed:', err);
      notifyBridgeGroup('⚠️ Chưa đăng nhập Zalo. Gửi <b>/login</b> để đăng nhập.');
    });
}

main().catch((err: unknown) => {
  console.error('[Boot] Fatal error:', err);
  process.exit(1);
});
