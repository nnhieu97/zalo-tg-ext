import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotKeyboard } from '@mtcute/node';
import { filters, type Dispatcher } from '@mtcute/dispatcher';

import { config } from './config.js';
import { requestShutdown } from './lifecycle.js';
import { getBotClient, isTelegramGroupAdmin } from './telegram/botClient.js';
import { toMtcuteHtml } from './telegram/html.js';
import { sendHtmlText } from './telegram/mediaSender.js';
import { escapeHtml } from './utils/format.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let _notifiedCommit: string | null = null;
let _isUpdating = false;
let _checkerStarted = false;

function gitExec(cmd: string): string {
  return execSync(cmd, { cwd: PROJECT_ROOT, stdio: 'pipe' }).toString().trim();
}

function getTargetBranch(): string {
  try {
    const branch = gitExec('git rev-parse --abbrev-ref HEAD');
    return branch && branch !== 'HEAD' ? branch : 'main';
  } catch {
    return 'main';
  }
}

function getNewCommit(): { branch: string; commit: string | null } {
  const branch = getTargetBranch();
  try {
    gitExec(`git fetch origin ${branch} --quiet`);
    const behind = gitExec(`git log HEAD..origin/${branch} --oneline`);
    if (!behind) return { branch, commit: null };
    return { branch, commit: gitExec(`git rev-parse --short origin/${branch}`) };
  } catch (err) {
    console.warn(`[Updater] Failed to check updates on branch ${branch}:`, err instanceof Error ? err.message : String(err));
    return { branch, commit: null };
  }
}

function getChangelog(branch: string): string {
  try {
    return gitExec(`git log HEAD..origin/${branch} --oneline --no-merges`);
  } catch {
    return '';
  }
}

export function registerUpdaterCallbacks(dp: Dispatcher): void {
  const isAuthorizedUpdateCallback = async (upd: Parameters<Parameters<Dispatcher['onCallbackQuery']>[1]>[0]) => {
    const inGroup = upd.chat.id === config.telegram.groupId;
    const inPrivate = upd.chat.type === 'user';
    return (inGroup || inPrivate) && await isTelegramGroupAdmin(upd.user.id, upd.client);
  };

  dp.onCallbackQuery(filters.equals('upd:skip'), async (upd) => {
    if (!await isAuthorizedUpdateCallback(upd)) {
      await upd.answer({ text: '⛔ Chỉ admin Telegram mới có thể thao tác.', alert: true }).catch(() => undefined);
      return;
    }
    await upd.answer({ text: '⏰ Đã huỷ' }).catch(() => undefined);
    await upd.client.deleteMessagesById(upd.chat.id, [upd.messageId]).catch(() => undefined);
  });

  dp.onCallbackQuery(filters.equals('upd:confirm'), async (upd) => {
    if (!await isAuthorizedUpdateCallback(upd)) {
      await upd.answer({ text: '⛔ Chỉ admin Telegram mới có thể cập nhật.', alert: true }).catch(() => undefined);
      return;
    }
    if (_isUpdating) {
      await upd.answer({ text: '⏳ Đang cập nhật...' }).catch(() => undefined);
      return;
    }
    _isUpdating = true;

    const editStatus = (htmlText: string) =>
      upd.editMessage({ text: toMtcuteHtml(htmlText) }).catch(() => undefined);

    try {
      await upd.answer({ text: '⏳ Đang cập nhật...' }).catch(() => undefined);
      await editStatus('<i>⏳ <b>Đang cập nhật...</b>\n\ngit pull...</i>');

      const branch = getTargetBranch();
      execSync(`git pull --rebase --autostash origin ${branch}`, { cwd: PROJECT_ROOT, stdio: 'pipe', timeout: 120_000 });
      await editStatus('<i>⏳ <b>Đang cập nhật...</b>\n\n✅ git pull\nnpm install...</i>');

      execSync('npm install', { cwd: PROJECT_ROOT, stdio: 'pipe', timeout: 180_000 });
      await editStatus('<i>⏳ <b>Đang cập nhật...</b>\n\n✅ git pull\n✅ npm install\nnpm run build...</i>');

      execSync('npm run build', { cwd: PROJECT_ROOT, stdio: 'pipe', timeout: 120_000 });

      if (process.env.ZALO_TG_RUNNER) {
        await editStatus('<i>✅ <b>Cập nhật thành công!</b>\nĐang khởi động lại...</i>');
        console.log('[Updater] Update complete — restarting via exit code 42');
        setTimeout(() => { void requestShutdown('Update installed', 42); }, 500);
      } else {
        await editStatus(
          '<i>✅ <b>Cập nhật thành công!</b>\nChạy <code>./run.sh</code> thay vì <code>npm start</code> để tự động restart.\nHoặc khởi động lại thủ công.</i>',
        );
        console.log('[Updater] Update complete — restart manually (run.sh not detected)');
        _isUpdating = false;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Updater] Update failed:', msg);
      await editStatus(`<i>❌ <b>Cập nhật thất bại.</b>\n<code>${escapeHtml(msg)}</code></i>`);
      _isUpdating = false;
    }
  });
}

export function startUpdateChecker(): void {
  if (_checkerStarted) return;
  _checkerStarted = true;

  const autoCheck = async () => {
    const { branch, commit } = getNewCommit();
    if (!commit || _notifiedCommit === commit) return;
    await sendUpdateNotification(commit, branch);
  };

  setTimeout(() => { void autoCheck(); }, 60_000);
  setInterval(() => { void autoCheck(); }, 10 * 60_000);
}

/** Send update notification with inline buttons to the configured group or admin DM. */
async function sendUpdateNotification(
  commit: string,
  branch: string,
  threadId?: number,
  chatId = config.telegram.groupId,
): Promise<void> {
  _notifiedCommit = commit;
  const changelog = getChangelog(branch);
  const body = changelog
    ? changelog.split('\n').slice(0, 10).map(l => `• ${escapeHtml(l)}`).join('\n')
    : '';
  try {
    await sendHtmlText(
      getBotClient(),
      chatId,
      `🔔 <b>Có bản cập nhật mới trên nhánh <code>${escapeHtml(branch)}</code>!</b> (<code>${commit}</code>)\n\n${body}`,
      {
        ...(threadId ? { threadId } : {}),
        replyMarkup: BotKeyboard.inline([[
          BotKeyboard.callback('🔄 Cập nhật ngay', 'upd:confirm'),
          BotKeyboard.callback('⏰ Để sau', 'upd:skip'),
        ]]),
      },
    );
  } catch (err) {
    console.error('[Updater] Failed to send notification:', err);
    _notifiedCommit = null;
  }
}

/**
 * Manual trigger — call from /update command.
 * Returns true if a new update was found and notified.
 */
export async function triggerUpdateCheck(
  threadId?: number,
  chatId = config.telegram.groupId,
): Promise<boolean> {
  const { branch, commit } = getNewCommit();
  console.log(`[Updater] Manual check (branch=${branch}): ${commit ? `new commit ${commit}` : 'up to date'}`);
  if (!commit) return false;
  await sendUpdateNotification(commit, branch, threadId, chatId);
  return true;
}
