/**
 * Interactive /setup wizard — configure bridge env vars straight from Telegram.
 *
 * Bool flags are answered with inline buttons; free-form values (thread lists)
 * are typed as a normal message in the bridge group. Changes are written back
 * to .env and take effect after /restart.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BotKeyboard, type ReplyMarkup } from '@mtcute/node';
import { filters, type Dispatcher } from '@mtcute/dispatcher';

import { config } from '../config.js';
import { PROJECT_ROOT } from '../utils/paths.js';
import { getBotClient, isTelegramGroupAdmin } from './botClient.js';
import { sendHtmlText } from './mediaSender.js';

export interface SetupStep {
  key: string;
  title: string;
  description: string;
  kind: 'bool' | 'text';
  current: (env: NodeJS.ProcessEnv) => string;
  condition?: (answers: Record<string, string>, env: NodeJS.ProcessEnv) => boolean;
}

export interface SetupSession {
  userId: number;
  threadId?: number;
  steps: SetupStep[];
  idx: number;
  answers: Record<string, string>;
  awaitingText: boolean;
  expiresAt: number;
}

const SESSION_TTL_MS = 10 * 60_000;
const _sessions = new Map<number, SetupSession>();

function currentBool(key: string, fallback: string): (env: NodeJS.ProcessEnv) => string {
  return (env) => env[key]?.trim() || fallback;
}

export const SETUP_STEPS: SetupStep[] = [
  {
    key: 'ZALO_SKIP_MUTED_GROUPS',
    title: 'ZALO_SKIP_MUTED_GROUPS',
    description: 'Bỏ qua hoàn toàn các nhóm Zalo đang mute (không mirror lên Telegram)?',
    kind: 'bool',
    current: currentBool('ZALO_SKIP_MUTED_GROUPS', '0'),
  },
  {
    key: 'ZALO_MUTE_SILENT',
    title: 'ZALO_MUTE_SILENT',
    description: 'Mirror thread Zalo đang mute thành tin Telegram silent (không ping)?',
    kind: 'bool',
    current: currentBool('ZALO_MUTE_SILENT', '1'),
  },
  {
    key: 'ZALO_DM_NATIVE_REACTION',
    title: 'ZALO_DM_NATIVE_REACTION',
    description: 'Hiển thị cảm xúc Zalo ở DM dạng native reaction trên tin nhắn?\nChọn Không nếu muốn dùng reply tổng hợp kèm số lượng (❤️ ×3 Tên).',
    kind: 'bool',
    current: currentBool('ZALO_DM_NATIVE_REACTION', '1'),
  },
  {
    key: 'ZALO_EXCLUDE_THREADS',
    title: 'ZALO_EXCLUDE_THREADS',
    description: 'Các thread Zalo KHÔNG mirror (ngăn cách bằng dấu phẩy): "type:id", type 0=DM, 1=nhóm.\nVí dụ: 0:123456789,1:987654321 — để trống nếu không cần.',
    kind: 'text',
    current: (env) => env.ZALO_EXCLUDE_THREADS?.trim() || '(trống)',
  },
];

function getSession(userId: number): SetupSession | undefined {
  const session = _sessions.get(userId);
  if (session && session.expiresAt < Date.now()) {
    _sessions.delete(userId);
    return undefined;
  }
  return session;
}

function formatEnvLine(key: string, value: string): string {
  const needsQuote = /[\s#"']/.test(value);
  return `${key}=${needsQuote ? JSON.stringify(value) : value}`;
}

/** Upsert keys into .env preserving comments, order and unrelated lines. */
export function writeEnvUpdates(updates: Record<string, string>, envPath?: string): string[] {
  const resolved = envPath ?? path.join(PROJECT_ROOT, '.env');
  const lines = existsSync(resolved) ? readFileSync(resolved, 'utf8').split('\n') : [];
  const pending = new Map(Object.entries(updates));
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && pending.has(m[1]!)) {
      out.push(formatEnvLine(m[1]!, pending.get(m[1]!)!));
      pending.delete(m[1]!);
    } else {
      out.push(line);
    }
  }
  for (const [key, value] of pending) out.push(formatEnvLine(key, value));
  writeFileSync(resolved, out.join('\n').replace(/\n+$/, '') + '\n', 'utf8');
  return Object.keys(updates);
}

function stepText(session: SetupSession, step: SetupStep): string {
  const total = session.steps.length;
  const value = session.answers[step.key];
  const suffix = value !== undefined ? `\nGiá trị mới: <b>${value}</b>` : '';
  return [
    `⚙️ <b>Cấu hình bridge</b> — bước ${Math.min(session.idx + 1, total)}/${total}`,
    '',
    `<b>${step.title}</b> — ${step.description}`,
    `Giá trị hiện tại: <code>${step.current(process.env)}</code>${suffix}`,
  ].join('\n');
}

function stepKeyboard(session: SetupSession): ReplyMarkup {
  const extra = [
    BotKeyboard.callback('⏭ Bỏ qua', 'setup:skip'),
    BotKeyboard.callback('❌ Huỷ', 'setup:cancel'),
  ];
  if (session.awaitingText) {
    return BotKeyboard.inline([extra]);
  }
  return BotKeyboard.inline([[
    BotKeyboard.callback('✅ Có', 'setup:bool:1'),
    BotKeyboard.callback('❌ Không', 'setup:bool:0'),
    ...extra,
  ]]);
}

async function sendWizardMessage(
  threadId: number | undefined,
  htmlText: string,
  replyMarkup?: ReplyMarkup,
): Promise<void> {
  await sendHtmlText(getBotClient(), config.telegram.groupId, htmlText, {
    threadId,
    replyMarkup,
  });
}

async function renderStep(session: SetupSession): Promise<void> {
  const step = session.steps[session.idx]!;
  const body = step.kind === 'bool'
    ? stepText(session, step)
    : stepText(session, step) + '\n\n✍️ Gửi giá trị vào khung chat bên dưới (tin nhắn này sẽ không được chuyển sang Zalo).';
  await sendWizardMessage(session.threadId, body, stepKeyboard(session));
}

async function advance(session: SetupSession): Promise<void> {
  session.idx++;
  while (session.idx < session.steps.length) {
    const step = session.steps[session.idx]!;
    if (!step.condition || step.condition(session.answers, process.env)) break;
    session.idx++;
  }
  if (session.idx >= session.steps.length) {
    _sessions.delete(session.userId);
    await finish(session);
    return;
  }
  session.awaitingText = session.steps[session.idx]!.kind === 'text';
  await renderStep(session);
}

async function finish(session: SetupSession): Promise<void> {
  const updated = writeEnvUpdates(session.answers);
  const summary = updated.length > 0
    ? 'Các biến đã cập nhật:\n' + updated.map(k => `• <code>${k} = ${session.answers[k]}</code>`).join('\n')
    : 'Không có biến nào thay đổi.';
  await sendWizardMessage(
    session.threadId,
    `✅ <b>Đã lưu cấu hình mới!</b>\n\n${summary}\n\n⚠️ Cần khởi động lại để áp dụng — gửi <b>/restart</b>.\nDùng Docker? Nhớ cập nhật thêm biến tương ứng trong docker-compose nếu cần.`,
  );
}

export function startSetupWizard(userId: number, threadId?: number): SetupSession {
  const session: SetupSession = {
    userId,
    threadId,
    steps: SETUP_STEPS,
    idx: 0,
    answers: {},
    awaitingText: SETUP_STEPS[0]!.kind === 'text',
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  _sessions.set(userId, session);
  void renderStep(session).catch(err => console.warn('[SetupWizard] Failed to render step:', err));
  return session;
}

export function registerSetupWizardCallbacks(dp: Dispatcher): void {
  dp.onCallbackQuery(filters.startsWith('setup:'), async (upd) => {
    const session = getSession(upd.user.id);
    if (!session) return;

    const data = upd.dataStr ?? '';
    if (data === 'setup:cancel') {
      _sessions.delete(session.userId);
      await upd.answer({ text: 'Đã huỷ.' }).catch(() => undefined);
      await sendWizardMessage(session.threadId, '<i>❌ Đã huỷ cấu hình.</i>').catch(() => undefined);
      return;
    }

    if (upd.chat.id !== config.telegram.groupId || !(await isTelegramGroupAdmin(upd.user.id, upd.client))) {
      await upd.answer({ text: '⛔ Chỉ admin mới có thể cấu hình.', alert: true }).catch(() => undefined);
      return;
    }

    if (data === 'setup:skip') {
      session.awaitingText = false;
      await upd.answer({ text: 'Bỏ qua' }).catch(() => undefined);
      await advance(session);
      return;
    }

    const boolMatch = data.match(/^setup:bool:([01])$/);
    if (boolMatch) {
      const step = session.steps[session.idx]!;
      session.answers[step.key] = boolMatch[1]!;
      session.awaitingText = false;
      await upd.answer({ text: 'Đã chọn' }).catch(() => undefined);
      await advance(session);
      return;
    }

    await upd.answer({}).catch(() => undefined);
  });
}

/** Consume a free-form text answer for the wizard. Returns true if consumed. */
export function consumeSetupTextAndAdvance(userId: number, text: string): boolean {
  const session = getSession(userId);
  if (!session || !session.awaitingText) return false;
  session.answers[session.steps[session.idx]!.key] = text.trim();
  session.awaitingText = false;
  void advance(session).catch(err => console.warn('[SetupWizard] Failed to advance step:', err));
  return true;
}

export function hasActiveSetup(userId: number): boolean {
  return getSession(userId) !== undefined;
}
