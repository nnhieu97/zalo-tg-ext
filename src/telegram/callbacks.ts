import { filters, type CallbackQueryContext, type Dispatcher } from '@mtcute/dispatcher';
import { BotKeyboard } from '@mtcute/node';
import { ThreadType } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  friendsCache,
  groupsCache,
  pollStore,
  store,
  userCache,
} from '../store.js';
import { cancelActiveQRLogin } from '../zalo/client.js';
import { cancelActiveAppLogin } from '../zalo/loginApp.js';
import { upsertGroupFromInfo } from '../zalo/directorySync.js';
import { escapeHtml } from '../utils/format.js';
import { requestShutdown } from '../lifecycle.js';
import { getBotClient, isTelegramGroupAdmin } from './botClient.js';
import { toMtcuteHtml } from './html.js';
import {
  getActiveLoginSession,
  getFriendRequestsMessage,
} from './commands.js';
import { registerInfoCallbacks } from './infoPanel.js';
import { deleteSearchSession, getSearchSession, renderSearchPage } from './searchView.js';
import {
  buildTopicUrl,
  doLockPoll,
  hasRestartSupervisor,
  sendBotHtml,
  sendBotNotice,
  type TelegramBridgeState,
} from './handlerContext.js';

/** Create a topic on Telegram and save its mapping in `store`. */
async function createMappedTopic(
  zaloId: string,
  threadType: 0 | 1,
  name: string,
): Promise<number> {
  const title = (threadType === ThreadType.Group ? `👥 ${name}` : `👤 ${name}`).slice(0, 128);
  const created = await getBotClient().createForumTopic({
    chatId: config.telegram.groupId,
    title,
  });
  const topicId = created.replyToMessage?.threadId ?? created.id;
  store.set({ topicId, zaloId, type: threadType, name });
  return topicId;
}

/** Open or create a topic, ping/welcome inside it, and turn the clicked button into a topic link. */
async function openOrCreateTopicCallback(
  upd: CallbackQueryContext,
  zaloId: string,
  threadType: 0 | 1,
  fallbackName: string,
): Promise<void> {
  try {
    let topicId = store.getTopicByZalo(zaloId, threadType);
    let isNew = false;

    if (topicId !== undefined) {
      try {
        await sendBotHtml(config.telegram.groupId, '<i>💬 Topic đang hoạt động. Nhấn để xem.</i>', {
          replyTo: topicId,
          replyMarkup: BotKeyboard.inline([[BotKeyboard.url('Mở topic ↗', buildTopicUrl(topicId))]]),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/thread not found|TOPIC_DELETED|TOPIC_CLOSED|TOPIC_ID_INVALID/i.test(msg)) {
          store.remove(topicId);
          topicId = undefined;
        }
      }
    }

    if (topicId === undefined) {
      topicId = await createMappedTopic(zaloId, threadType, fallbackName);
      isNew = true;
      await sendBotHtml(
        config.telegram.groupId,
        threadType === ThreadType.Group
          ? `<i>✅ Đã tạo topic cho nhóm <b>${escapeHtml(fallbackName)}</b>. Tin nhắn từ nhóm sẽ xuất hiện tại đây.</i>`
          : `<i>✅ Đã tạo topic cho <b>${escapeHtml(fallbackName)}</b>. Nhắn tin tại đây để chat với họ qua Zalo.</i>`,
        { replyTo: topicId },
      ).catch(() => undefined);
    }

    await upd.answer({ text: isNew ? '✅ Đã tạo topic!' : 'ℹ️ Topic đã tồn tại' });

    const searchMsg = await upd.getMessage().catch(() => null);
    const dataStr = upd.dataStr ?? '';
    if (searchMsg?.markup?.type === 'inline' && dataStr) {
      const nextRows = searchMsg.markup.buttons.map((row) =>
        row.map((btn) => {
          if (
            btn.type._ === 'inlineButtonTypeCallback'
            && Buffer.from(btn.type.data).toString('utf8') === dataStr
          ) {
            const label = btn.text.endsWith(' ✅') ? btn.text : `${btn.text} ✅`;
            return BotKeyboard.url(label, buildTopicUrl(topicId));
          }
          return btn;
        }),
      );
      await upd.editMessage({ replyMarkup: BotKeyboard.inline(nextRows) }).catch(() => undefined);
    }
  } catch (err) {
    await upd.answer({ text: `❌ Lỗi tạo topic: ${String(err)}`, alert: true }).catch(() => undefined);
  }
}

/** Require connected Zalo API for callback handlers. */
async function requireApi(upd: CallbackQueryContext, state: TelegramBridgeState): Promise<ZaloAPI | null> {
  if (state.currentApi) return state.currentApi;
  await upd.answer({ text: '❌ Zalo chưa kết nối.' }).catch(() => undefined);
  return null;
}

/** Register all inline callback query handlers on the mtcute Dispatcher. */
export function registerCallbacks(dp: Dispatcher, state: TelegramBridgeState): void {
  // restart:<confirm|cancel>:<ownerId>
  dp.onCallbackQuery(filters.startsWith('restart:'), async (upd) => {
    const [, action, ownerId] = (upd.dataStr ?? '').split(':');
    if (String(upd.user.id) !== ownerId || !await isTelegramGroupAdmin(upd.user.id, getBotClient())) {
      await upd.answer({ text: '⛔ Bạn không có quyền thao tác.', alert: true });
      return;
    }
    if (action === 'cancel') {
      await upd.answer({ text: 'Đã huỷ.' });
      await upd.editMessage({ text: toMtcuteHtml('<i>❌ Đã huỷ khởi động lại.</i>') }).catch(() => undefined);
      return;
    }
    if (action === 'confirm') {
      if (!hasRestartSupervisor()) {
        await upd.answer({ text: 'Không có process supervisor.', alert: true });
        return;
      }
      await upd.answer({ text: 'Đang khởi động lại…' });
      await upd.editMessage({ text: toMtcuteHtml('<i>🔄 Bridge đang khởi động lại…</i>') }).catch(() => undefined);
      setTimeout(() => { void requestShutdown('Restart requested from Telegram', 43); }, 500);
    }
  });

  // login_cancel:<web|app>:<sessionId>
  dp.onCallbackQuery(filters.startsWith('login_cancel:'), async (upd) => {
    const [, kind, sessionId] = (upd.dataStr ?? '').split(':');
    const session = (kind === 'web' || kind === 'app') ? getActiveLoginSession(kind) : null;

    if (!session || session.id !== sessionId) {
      await upd.answer({ text: 'ℹ️ Phiên đăng nhập này đã kết thúc.' });
      await upd.editMessageWith((m) => ({ text: m.textWithEntities })).catch(() => undefined);
      return;
    }
    if (session.requestedBy !== upd.user.id) {
      await upd.answer({ text: '⛔ Chỉ người tạo phiên mới có thể dừng.', alert: true });
      return;
    }

    session.cancelled = true;
    const stopped = kind === 'web' ? cancelActiveQRLogin() : cancelActiveAppLogin();
    await upd.editMessageWith((m) => ({ text: m.textWithEntities })).catch(() => undefined);
    await upd.answer({ text: stopped ? '🛑 Đã dừng phiên đăng nhập.' : 'ℹ️ Phiên đã kết thúc.' });

    const cbMsg = await upd.getMessage().catch(() => null);
    const threadId = cbMsg?.isTopicMessage ? (cbMsg.replyToMessage?.threadId ?? undefined) : undefined;
    await sendBotNotice(
      upd.chat.id,
      '🛑 Đã dừng phiên đăng nhập. Bạn có thể chạy phiên mới ngay.',
      { replyTo: threadId },
    ).catch(() => undefined);
  });

  // lock_poll:<pollId>
  dp.onCallbackQuery(filters.startsWith('lock_poll:'), async (upd) => {
    const pollId = Number((upd.dataStr ?? '').slice('lock_poll:'.length));
    const entry = pollStore.getByPollId(pollId);
    const api = state.currentApi;
    if (!entry || !api) {
      await upd.answer({ text: '❌ Không tìm thấy bình chọn.' });
      return;
    }
    try {
      await doLockPoll(entry, api);
      await upd.answer({ text: '✅ Đã khoá bình chọn' });
    } catch (err) {
      console.error('[TG→Zalo] lock_poll callback error:', err);
      await upd.answer({ text: '❌ Lỗi khoá bình chọn' }).catch(() => undefined);
    }
  });

  // lg:<topicId|cancel> (leave group confirm)
  dp.onCallbackQuery(filters.startsWith('lg:'), async (upd) => {
    const data = upd.dataStr ?? '';
    if (data === 'lg:cancel') {
      await upd.answer({ text: '❌ Đã huỷ' });
      await upd.editMessage({ text: toMtcuteHtml('<i>❌ Đã huỷ rời nhóm.</i>') }).catch(() => undefined);
      return;
    }
    const topicId = Number(data.slice(3));
    const entry = store.getEntryByTopic(topicId);
    const api = await requireApi(upd, state);
    if (!entry || !api) {
      await upd.answer({ text: '❌ Không tìm thấy topic.' }).catch(() => undefined);
      return;
    }
    try {
      await api.leaveGroup(entry.zaloId);
      groupsCache.remove(entry.zaloId);
      store.remove(topicId);
      await upd.client.toggleForumTopicClosed({
        chatId: config.telegram.groupId,
        topicId,
        closed: true,
      }).catch(() => undefined);
      await upd.answer({ text: '✅ Đã rời nhóm' });
      await upd.editMessage({
        text: toMtcuteHtml(`<i>🚪 Đã rời nhóm <b>${escapeHtml(entry.name)}</b>.</i>`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi rời nhóm: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // sp:<searchId>:<page> (paginate /search results)
  dp.onCallbackQuery(filters.startsWith('sp:'), async (upd) => {
    const [, searchId, pageRaw] = (upd.dataStr ?? '').split(':');
    const session = searchId ? getSearchSession(searchId) : null;
    if (!session) {
      await upd.answer({ text: '⚠️ Phiên tìm kiếm đã hết hạn, vui lòng /search lại.', alert: true }).catch(() => undefined);
      return;
    }
    const page = Number(pageRaw) || 0;
    const view = renderSearchPage(session, page);
    await upd.answer({}).catch(() => undefined);
    await upd.editMessage({
      text: toMtcuteHtml(view.html),
      replyMarkup: view.replyMarkup,
    }).catch(() => undefined);
  });

  // sx:<searchId> (cancel/dismiss /search results)
  dp.onCallbackQuery(filters.startsWith('sx:'), async (upd) => {
    const searchId = (upd.dataStr ?? '').slice(3);
    if (searchId) deleteSearchSession(searchId);
    await upd.answer({}).catch(() => undefined);
    try {
      await upd.client.deleteMessagesById(upd.chat.id, [upd.messageId]);
    } catch {
      await upd.editMessage({ text: toMtcuteHtml('<i>❌ Đã huỷ tìm kiếm.</i>') }).catch(() => undefined);
    }
  });

  // sc:<uid> (open/create friend/user DM topic)
  dp.onCallbackQuery(filters.startsWith('sc:'), async (upd) => {
    const uid = (upd.dataStr ?? '').slice(3);
    const name = friendsCache.get(uid)?.displayName || userCache.getName(uid) || uid;
    await openOrCreateTopicCallback(upd, uid, ThreadType.User, name);
  });

  // sg:<groupId> (open/create group topic)
  dp.onCallbackQuery(filters.startsWith('sg:'), async (upd) => {
    const groupId = (upd.dataStr ?? '').slice(3);
    const name = groupsCache.search('', Number.MAX_SAFE_INTEGER).find((g) => g.groupId === groupId)?.name || groupId;
    await openOrCreateTopicCallback(upd, groupId, ThreadType.Group, name);
  });

  // fr:<uid> (friend shortcut alias to open chat)
  dp.onCallbackQuery(filters.startsWith('fr:'), async (upd) => {
    const uid = (upd.dataStr ?? '').slice(3);
    const name = friendsCache.get(uid)?.displayName || userCache.getName(uid) || uid;
    await openOrCreateTopicCallback(upd, uid, ThreadType.User, name);
  });

  // af:<uid> (send friend request)
  dp.onCallbackQuery(filters.startsWith('af:'), async (upd) => {
    const uid = (upd.dataStr ?? '').slice(3);
    const api = await requireApi(upd, state);
    if (!api) return;
    try {
      await api.sendFriendRequest('Xin chào, mình muốn kết bạn qua Zalo.', uid);
      const name = userCache.getName(uid) || uid;
      await upd.answer({ text: '✅ Đã gửi lời mời kết bạn!' });
      await upd.editMessage({
        text: toMtcuteHtml(`<i>✅ Đã gửi lời mời kết bạn tới <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>).</i>`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // frq_pg:<page>
  dp.onCallbackQuery(filters.startsWith('frq_pg:'), async (upd) => {
    const page = Number((upd.dataStr ?? '').slice('frq_pg:'.length)) || 0;
    const view = await getFriendRequestsMessage(page);
    await upd.answer({}).catch(() => undefined);
    await upd.editMessage({
      text: toMtcuteHtml(view.text),
      ...(view.replyMarkup ? { replyMarkup: view.replyMarkup } : {}),
    }).catch(() => undefined);
  });

  // frq_x (close /friendrequests message)
  dp.onCallbackQuery(filters.equals('frq_x'), async (upd) => {
    await upd.answer({}).catch(() => undefined);
    try {
      await upd.client.deleteMessagesById(upd.chat.id, [upd.messageId]);
    } catch {
      await upd.editMessage({ text: toMtcuteHtml('<i>❌ Đã đóng danh sách lời mời kết bạn.</i>') }).catch(() => undefined);
    }
  });

  // afr:<uid> or afr:reject:<uid>
  dp.onCallbackQuery(filters.startsWith('afr:'), async (upd) => {
    const data = upd.dataStr ?? '';
    const api = await requireApi(upd, state);
    if (!api) return;
    const isReject = data.startsWith('afr:reject:');
    const uid = isReject ? data.slice('afr:reject:'.length) : data.slice(4);
    try {
      if (isReject) {
        await api.rejectFriendRequest(uid);
        await upd.answer({ text: '❌ Đã từ chối lời mời.' });
      } else {
        await api.acceptFriendRequest(uid);
        const name = userCache.getName(uid) || uid;
        friendsCache.upsert({ userId: uid, displayName: name });
        await upd.answer({ text: '✅ Đã đồng ý kết bạn!' });
      }
      const view = await getFriendRequestsMessage(0);
      await upd.editMessage({
        text: toMtcuteHtml(view.text),
        ...(view.replyMarkup ? { replyMarkup: view.replyMarkup } : {}),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // ufr:<uid> (undo sent friend request)
  dp.onCallbackQuery(filters.startsWith('ufr:'), async (upd) => {
    const uid = (upd.dataStr ?? '').slice(4);
    const api = await requireApi(upd, state);
    if (!api) return;
    try {
      await api.undoFriendRequest(uid);
      await upd.answer({ text: '🗑 Đã thu hồi lời mời kết bạn.' });
      const view = await getFriendRequestsMessage(0);
      await upd.editMessage({
        text: toMtcuteHtml(view.text),
        ...(view.replyMarkup ? { replyMarkup: view.replyMarkup } : {}),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // jgi:<groupId>
  dp.onCallbackQuery(filters.startsWith('jgi:'), async (upd) => {
    const groupId = (upd.dataStr ?? '').slice(4);
    const api = await requireApi(upd, state);
    if (!api) return;
    try {
      await api.joinGroupInviteBox(groupId);
      const gInfo = await api.getGroupInfo(groupId).catch(() => null) as {
        gridInfoMap?: Record<string, { name?: string; totalMember?: number }>;
      } | null;
      upsertGroupFromInfo(groupId, gInfo?.gridInfoMap?.[groupId]);
      await upd.answer({ text: '✅ Đã tham gia nhóm!' });
      await upd.editMessage({
        text: toMtcuteHtml(`<i>✅ Đã tham gia nhóm <code>${escapeHtml(groupId)}</code>.</i>`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi tham gia nhóm: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // /info panel callbacks (`i:...`)
  registerInfoCallbacks(dp, state);

  // gm:<approve|reject>:<groupId>:<uid> (for live Zalo join_request notifications)
  dp.onCallbackQuery(filters.startsWith('gm:'), async (upd) => {
    const [, action, groupId, uid] = (upd.dataStr ?? '').split(':');
    const api = await requireApi(upd, state);
    if (!api || !groupId || !uid) return;
    if (action !== 'approve' && action !== 'reject') return;

    const name = userCache.getNameInGroup(uid, groupId) || userCache.getName(uid) || uid;
    try {
      await api.reviewPendingMemberRequest({
        members: [uid],
        isApprove: action === 'approve',
      }, groupId);
      const statusText = action === 'approve'
        ? `<i>✅ Đã duyệt <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>) vào nhóm.</i>`
        : `<i>❌ Đã từ chối yêu cầu vào nhóm của <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>).</i>`;
      await upd.answer({ text: action === 'approve' ? '✅ Đã duyệt thành viên.' : '❌ Đã từ chối.' });
      await upd.editMessage({ text: toMtcuteHtml(statusText) }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi thao tác: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });
}
