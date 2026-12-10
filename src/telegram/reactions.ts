import type { Dispatcher } from '@mtcute/dispatcher';
import { Reactions, ThreadType } from 'zca-js';
import { config } from '../config.js';
import {
  msgStore,
  reactionEchoStore,
  sentMsgStore,
  tgReactionEchoStore,
} from '../store.js';
import { withZaloRetry } from '../utils/zaloRetry.js';
import { recallSentMessage, type TelegramBridgeState } from './handlerContext.js';
import { getUserSelfId } from './userClient.js';

const TG_TO_ZALO: Record<string, Reactions> = {
  '❤️': Reactions.HEART,
  '❤': Reactions.HEART,
  '🔥': Reactions.HEART,
  '🥰': Reactions.HEART,
  '😍': Reactions.HEART,
  '😘': Reactions.HEART,
  '👍': Reactions.LIKE,
  '👏': Reactions.LIKE,
  '🎉': Reactions.LIKE,
  '🤩': Reactions.LIKE,
  '😆': Reactions.HAHA,
  '😂': Reactions.HAHA,
  '🤣': Reactions.HAHA,
  '😁': Reactions.HAHA,
  '😄': Reactions.HAHA,
  '😮': Reactions.WOW,
  '😱': Reactions.WOW,
  '🤯': Reactions.WOW,
  '😢': Reactions.CRY,
  '😭': Reactions.CRY,
  '💔': Reactions.BROKEN_HEART,
  '😡': Reactions.ANGRY,
  '🤬': Reactions.ANGRY,
  '👎': Reactions.DISLIKE,
  '💩': Reactions.SHIT,
  '🌹': Reactions.ROSE,
  '😕': Reactions.CONFUSED,
  '🤔': Reactions.CONFUSED,
  '😉': Reactions.WINK,
  '👌': Reactions.OK,
  '🙏': Reactions.PRAY,
  '😎': Reactions.COOL,
};

function toEmojiList(items: ReadonlyArray<unknown>): string[] {
  return items.filter((item): item is string => typeof item === 'string');
}

/** Register Telegram message reaction handler (sync reactions + 🙈 recall gesture) on Dispatcher. */
export function registerReactions(dp: Dispatcher, state: TelegramBridgeState): void {
  dp.onBotReactionUpdate(async (upd) => {
    if (upd.chat.id !== config.telegram.groupId) return;
    if (upd.actor.type === 'user' && upd.actor.isBot) return;

    const api = state.currentApi;
    if (!api) {
      console.warn(`[TG→Zalo] Reaction skipped: Zalo API not connected (tgMsgId=${upd.messageId})`);
      return;
    }

    const before = toEmojiList(upd.before);
    const after = toEmojiList(upd.after);
    const beforeSet = new Set(before);
    const afterSet = new Set(after);

    const added = after.filter((e) => !beforeSet.has(e));
    const removed = before.filter((e) => !afterSet.has(e));

    const mappedAdds = added.map((e) => TG_TO_ZALO[e]).filter((r): r is Reactions => Boolean(r));
    const icon = mappedAdds[0]
      ?? (removed.length > 0 && after.length === 0 ? Reactions.NONE : undefined);

    // Suppress echo loops when User-bot places/clears a reaction synced from Zalo.
    // The human's Telegram account matches getUserSelfId(), so match short-lived
    // (chatId, msgId, emoji) marks rather than ignoring all updates from self.
    const userSelfId = getUserSelfId();
    if (upd.actor.type === 'user' && userSelfId !== null && upd.actor.id === userSelfId) {
      if (added.length > 0 && added.some((e) => tgReactionEchoStore.consume(upd.chat.id, upd.messageId, e))) {
        return;
      }
      if (added.length === 0 && removed.length > 0 && after.length === 0
        && tgReactionEchoStore.consume(upd.chat.id, upd.messageId, '')) {
        return;
      }
    }

    const quote = msgStore.getQuote(upd.messageId);
    const sent = sentMsgStore.get(upd.messageId);
    const targetMsgId = quote?.msgId ?? (sent?.msgIds[0] !== undefined ? String(sent.msgIds[0]) : '');
    const targetCliMsgId = quote?.cliMsgId ?? '';
    const targetZaloId = quote?.zaloId ?? sent?.zaloId;
    const targetThreadType: ThreadType = quote?.threadType ?? sent?.threadType ?? ThreadType.User;

    // 🙈 recall gesture on our own sent message
    if (added.includes('🙈') && sent && targetMsgId && targetCliMsgId && targetCliMsgId !== '0') {
      try {
        await recallSentMessage(api, {
          chatId: upd.chat.id,
          tgMsgId: upd.messageId,
          msgId: targetMsgId,
          cliMsgId: targetCliMsgId,
          zaloId: sent.zaloId,
          threadType: sent.threadType,
          noticeHtml: '<i>🗑 Bạn đã thu hồi tin nhắn này trên Zalo.</i>',
        });
        return;
      } catch (err) {
        console.error('[TG→Zalo] Failed recall via 🙈 reaction:', err);
      }
    }

    if (!targetMsgId || !targetZaloId) {
      console.log(`[TG→Zalo] Reaction skipped: no Zalo mapping for tgMsgId=${upd.messageId}`);
      return;
    }
    if (!targetCliMsgId || targetCliMsgId === '0') {
      console.warn(`[TG→Zalo] Reaction skipped: missing cliMsgId for tgMsgId=${upd.messageId} zaloMsgId=${targetMsgId}`);
      return;
    }
    if (icon === undefined) return;

    reactionEchoStore.mark(targetZaloId, targetMsgId, icon);
    try {
      await withZaloRetry(
        () => api.addReaction(icon, {
          data: { msgId: targetMsgId, cliMsgId: targetCliMsgId },
          threadId: targetZaloId,
          type: targetThreadType,
        }),
        'addReaction',
      );
      console.log(
        icon === Reactions.NONE
          ? `[TG→Zalo] Reaction removed → Zalo on msg ${targetMsgId}`
          : `[TG→Zalo] Reaction "${added[0] ?? icon}" → Zalo "${icon}" on msg ${targetMsgId}`,
      );
    } catch (err) {
      reactionEchoStore.cancel(targetZaloId, targetMsgId, icon);
      console.error('[TG→Zalo] addReaction failed:', err);
    }
  });
}
