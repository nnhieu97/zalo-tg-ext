import { BotKeyboard, type MessageEntity, type TelegramClient } from '@mtcute/node';
import type { MessageContext } from '@mtcute/dispatcher';
import type { PollOptions, SendMessageQuote } from 'zca-js';
import { ThreadType } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  aliasCache,
  markRecalled,
  msgStore,
  pollStore,
  recallNotifiedStore,
  sentMsgStore,
  userCache,
  type PollEntry,
} from '../store.js';
import { escapeHtml } from '../utils/format.js';
import { tgQueue } from '../utils/tgQueue.js';
import { withZaloRetry } from '../utils/zaloRetry.js';
import { getBotClient, isTelegramGroupAdmin } from './botClient.js';
import { toMtcuteHtml } from './html.js';

export const MAX_ZALO_TEXT_LENGTH = 2000;
export const BRIDGE_START_TIME = Date.now();

export interface TelegramBridgeState {
  currentApi: ZaloAPI | null;
  onZaloLogin: (api: ZaloAPI) => void | Promise<void>;
}

/** Split text longer than Zalo's 2000-character limit along paragraph/line/space boundaries. */
export function splitLongText(text: string): string[] {
  if (text.length <= MAX_ZALO_TEXT_LENGTH) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = start + MAX_ZALO_TEXT_LENGTH;
    if (end >= text.length) {
      chunks.push(text.slice(start));
      break;
    }
    const paraBreak = text.lastIndexOf('\n\n', end);
    if (paraBreak > start) end = paraBreak;
    else {
      const lineBreak = text.lastIndexOf('\n', end);
      if (lineBreak > start) end = lineBreak;
      else {
        const spaceBreak = text.lastIndexOf(' ', end);
        if (spaceBreak > start) end = spaceBreak;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** Check if a process supervisor (run.sh / tsx watcher) will restart on exit code 43. */
export function hasRestartSupervisor(): boolean {
  return process.env.ZALO_TG_RUNNER === '1'
    || process.execArgv.some((arg) => arg.includes('tsx'));
}

/** Extract Telegram forum topic ID (undefined for General / non-forum messages). */
export function getTopicId(msg: MessageContext): number | undefined {
  if (!msg.isTopicMessage) return undefined;
  return msg.replyToMessage?.threadId ?? undefined;
}

/**
 * Extract the actual replied-to message ID in a forum topic.
 * In MTProto, non-reply messages inside a topic carry a reply header pointing
 * at the topic's top message (`isForumTopic === true` with `replyToTopId === undefined`).
 */
export function getReplyToMsgId(msg: MessageContext): number | undefined {
  const reply = msg.replyToMessage;
  if (!reply?.id) return undefined;
  if (reply.isForumTopic && reply.raw.replyToTopId === undefined) {
    return undefined;
  }
  return reply.id;
}

/** Check if the sender of a message is a Telegram bot. */
export function isFromBot(msg: MessageContext): boolean {
  return msg.sender.type === 'user' && msg.sender.isBot;
}

/** Send an HTML text message via the mtcute bot client queued through tgQueue. */
export async function sendBotHtml(
  chatId: number,
  htmlText: string,
  opts?: {
    replyTo?: number;
    replyMarkup?: Parameters<TelegramClient['sendText']>[2] extends infer O
      ? O extends { replyMarkup?: infer R } ? R : never
      : never;
    disableWebPreview?: boolean;
  },
) {
  const client = getBotClient();
  return tgQueue(() =>
    client.sendText(chatId, toMtcuteHtml(htmlText), {
      ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts?.replyMarkup ? { replyMarkup: opts.replyMarkup } : {}),
      ...(opts?.disableWebPreview !== undefined ? { disableWebPreview: opts.disableWebPreview } : {}),
    }),
  );
}

/**
 * Format a plain system notification as an italic HTML notice with a trailing period
 * so bot messages are visually distinct from bridged user messages.
 */
export function formatBotNoticeHtml(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const withPunctuation = /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return `<i>${escapeHtml(withPunctuation)}</i>`;
}

/** Send an italic system notification via the mtcute bot client queued through tgQueue. */
export async function sendBotNotice(
  chatId: number,
  text: string,
  opts?: {
    replyTo?: number;
    replyMarkup?: Parameters<TelegramClient['sendText']>[2] extends infer O
      ? O extends { replyMarkup?: infer R } ? R : never
      : never;
  },
) {
  return sendBotHtml(chatId, formatBotNoticeHtml(text), opts);
}

/** Verify Telegram group admin permission; reply with error notice if denied. */
export async function requireTelegramOperator(msg: MessageContext, action: string): Promise<boolean> {
  const userId = msg.sender.id;
  if (userId && await isTelegramGroupAdmin(userId, getBotClient())) return true;
  const topicId = getTopicId(msg);
  await sendBotNotice(
    msg.chat.id,
    `⛔ Chỉ admin Telegram mới có thể ${action}.`,
    { replyTo: topicId },
  ).catch(() => undefined);
  return false;
}

/** Normalize a phone query (9-15 digits) or return null. */
export function normalizePhoneSearchQuery(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed || !/^[+()\d.\s-]+$/.test(trimmed)) return null;
  const digitsOnly = trimmed.replace(/\D/g, '');
  return digitsOnly.length >= 9 && digitsOnly.length <= 15 ? digitsOnly : null;
}

/** Build deep-link URL to a topic in the bridge supergroup. */
export function buildTopicUrl(topicId: number): string {
  const chatId = String(config.telegram.groupId);
  const internalChatId = chatId.startsWith('-100') ? chatId.slice(4) : chatId.replace(/^-/, '');
  return `https://t.me/c/${internalChatId}/${topicId}`;
}

/**
 * Resolve TG mention entities (or plain-text @Name patterns) in a string
 * to Zalo mention objects. Works for both text and media captions.
 */
export function resolveTgMentions(
  text: string,
  entities: ReadonlyArray<MessageEntity> | undefined,
  forZaloGroup: boolean,
  zaloId?: string,
): Array<{ pos: number; uid: string; len: number }> {
  const result: Array<{ pos: number; uid: string; len: number }> = [];
  if (!forZaloGroup) return result;

  if (entities) {
    for (const e of entities) {
      if (e.kind === 'mention') {
        const rawName = text.slice(e.offset + 1, e.offset + e.length);
        const uid = (zaloId
          ? userCache.resolveByNameInGroup(rawName, zaloId)
          : userCache.resolveByName(rawName))
          ?? aliasCache.resolveByAlias(rawName);
        if (uid) result.push({ pos: e.offset, uid, len: e.length });
      } else if (e.kind === 'text_mention') {
        const rawName = text.slice(e.offset, e.offset + e.length).replace(/^@/, '').trim();
        if (rawName) {
          const uid = (zaloId
            ? userCache.resolveByNameInGroup(rawName, zaloId)
            : userCache.resolveByName(rawName))
            ?? aliasCache.resolveByAlias(rawName);
          if (uid) result.push({ pos: e.offset, uid, len: e.length });
        }
      }
    }
  }

  if (result.length === 0) {
    const atPattern = /@([\p{L}\p{N}_]+(?:\s[\p{L}\p{N}_]+){0,3})/gu;
    let m: RegExpExecArray | null;
    while ((m = atPattern.exec(text)) !== null) {
      const captured = m[1];
      if (/^(all|everyone|tất\s*cả)$/i.test(captured)) {
        result.push({ pos: m.index, uid: '-1', len: m[0].length });
        continue;
      }
      const words = captured.split(' ');
      for (let end = words.length; end >= 1; end--) {
        const candidate = words.slice(0, end).join(' ');
        const uid = (zaloId
          ? userCache.resolveByNameInGroup(candidate, zaloId)
          : userCache.resolveByName(candidate))
          ?? aliasCache.resolveByAlias(candidate);
        if (uid) {
          result.push({ pos: m.index, uid, len: ('@' + candidate).length });
          break;
        }
      }
    }
  }

  return result;
}

/**
 * When a TG user replies to a forwarded Zalo message from another person in a group,
 * prepend "@Name " so the recipient on Zalo sees who is being addressed.
 */
export function buildReplyAutoMention(
  replyToMsgId: number | undefined,
  threadType: ThreadType,
): { prefix: string; mention: { pos: number; uid: string; len: number } } | null {
  if (replyToMsgId === undefined || threadType !== ThreadType.Group) return null;
  if (sentMsgStore.get(replyToMsgId) !== undefined) return null;
  const quote = msgStore.getQuote(replyToMsgId);
  if (!quote) return null;
  const name = userCache.getName(quote.uidFrom)?.trim();
  if (!name) return null;
  const mentionText = `@${name}`;
  return {
    prefix: `${mentionText} `,
    mention: { pos: 0, uid: quote.uidFrom, len: mentionText.length },
  };
}

/** Build Zalo quote data for a Telegram reply message ID when confirmed by Zalo echo. */
export function getZaloQuote(
  replyToMsgId: number | undefined,
  expectedZaloId: string,
): SendMessageQuote | undefined {
  if (!replyToMsgId) return undefined;
  const q = msgStore.getQuote(replyToMsgId);
  if (!q || q.zaloId !== expectedZaloId) return undefined;
  if (!q.cliMsgId || q.cliMsgId === '0') return undefined;
  return {
    msgId: q.msgId,
    cliMsgId: q.cliMsgId,
    ts: q.ts,
    uidFrom: q.uidFrom,
    content: q.content as SendMessageQuote['content'],
    msgType: q.msgType,
    propertyExt: undefined,
    ttl: q.ttl,
  };
}

/** Format poll scoreboard HTML matching Zalo → Telegram visual layout. */
export function buildPollScoreText(
  question: string,
  options: Pick<PollOptions, 'content' | 'votes'>[],
  closed: boolean,
): string {
  const total = options.reduce((s, o) => s + (o.votes ?? 0), 0);
  const lines = options.map((o) => {
    const pct = total > 0 ? Math.round(((o.votes ?? 0) / total) * 100) : 0;
    const filled = Math.round(pct / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    return `${escapeHtml(o.content)}\n  ${bar} ${o.votes ?? 0} phiếu (${pct}%)`;
  });
  const header = closed ? '🔒 <b>Bình chọn đã khoá</b>' : '📊 <b>Bình chọn</b>';
  return `${header}: <b>${escapeHtml(question)}</b>\n\n${lines.join('\n')}`;
}

/** Fetch live Zalo poll detail and update (or recreate) the Telegram scoreboard message. */
export async function refreshPollScore(
  entry: PollEntry,
  api?: ZaloAPI | null,
  closedOverride?: boolean,
): Promise<void> {
  const client = getBotClient();
  const detail = api
    ? await withZaloRetry(() => api.getPollDetail(entry.pollId), 'getPollDetail').catch(() => null)
    : null;

  const question = detail?.question || 'Bình chọn';
  const options = detail?.options?.length
    ? detail.options
    : entry.options.map((o) => ({ content: o.content, votes: 0 }));
  const isClosed = closedOverride ?? Boolean(detail?.closed);

  const scoreHtml = toMtcuteHtml(buildPollScoreText(question, options, isClosed));
  const replyMarkup = isClosed
    ? undefined
    : BotKeyboard.inline([[BotKeyboard.callback('🔒 Khoá bình chọn', `lock_poll:${entry.pollId}`)]]);

  try {
    await tgQueue(() =>
      client.editMessage({
        chatId: config.telegram.groupId,
        message: entry.tgScoreMsgId,
        text: scoreHtml,
        ...(replyMarkup ? { replyMarkup } : {}),
      }),
    );
  } catch {
    const newScore = await sendBotHtml(
      config.telegram.groupId,
      buildPollScoreText(question, options, isClosed),
      { replyTo: entry.tgPollMsgId, replyMarkup },
    ).catch(() => null);
    if (newScore) {
      pollStore.updateScoreMsg(entry.pollId, newScore.id);
    }
  }
}

/** Lock a poll on Zalo, close corresponding Telegram poll messages, and update scoreboard. */
export async function doLockPoll(entry: PollEntry, api: ZaloAPI): Promise<void> {
  const client = getBotClient();
  await withZaloRetry(() => api.lockPoll(entry.pollId), 'lockPoll');
  await tgQueue(() =>
    client.closePoll({ chatId: config.telegram.groupId, message: entry.tgPollMsgId }),
  ).catch(() => undefined);
  if (entry.tgOrigPollMsgId) {
    await tgQueue(() =>
      client.closePoll({ chatId: config.telegram.groupId, message: entry.tgOrigPollMsgId! }),
    ).catch(() => undefined);
  }
  await refreshPollScore(entry, api, true);
}

/**
 * Recall a sent message on Zalo, suppress duplicate undo notifications from Zalo,
 * and reply to the mapped Telegram message with an italic system notice.
 */
export async function recallSentMessage(
  api: ZaloAPI,
  params: {
    chatId?: number;
    tgMsgId: number;
    msgId: string;
    cliMsgId: string;
    zaloId: string;
    threadType: ThreadType;
    noticeHtml?: string;
  },
): Promise<void> {
  const {
    chatId = config.telegram.groupId,
    tgMsgId,
    msgId,
    cliMsgId,
    zaloId,
    threadType,
    noticeHtml = '<i>🗑 Bạn đã thu hồi tin nhắn này trên Zalo.</i>',
  } = params;

  await withZaloRetry(
    () => api.undo({ msgId, cliMsgId }, zaloId, threadType),
    'undo',
  );
  markRecalled(msgId);
  recallNotifiedStore.markIfFirst(msgId);
  if (cliMsgId !== msgId) {
    markRecalled(cliMsgId);
    recallNotifiedStore.markIfFirst(cliMsgId);
  }
  await sendBotHtml(chatId, noticeHtml, { replyTo: tgMsgId });
}
