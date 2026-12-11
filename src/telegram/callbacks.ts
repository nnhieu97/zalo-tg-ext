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
import { appGetGroupInfo, appGetGroupMembersInfo } from '../zalo/appApi.js';
import { escapeHtml } from '../utils/format.js';
import { requestShutdown } from '../lifecycle.js';
import { getBotClient, isTelegramGroupAdmin } from './botClient.js';
import { toMtcuteHtml } from './html.js';
import { getActiveLoginSession, getFriendRequestsMessage } from './commands.js';
import {
  buildTopicUrl,
  doLockPoll,
  hasRestartSupervisor,
  sendBotHtml,
  sendBotPlain,
  type TelegramBridgeState,
} from './handlerContext.js';

const ADMIN_MEMBERS_PAGE_SIZE = 10;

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
        await sendBotHtml(config.telegram.groupId, '💬 Topic đang hoạt động. Nhấn để xem.', {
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
          ? `✅ Đã tạo topic cho nhóm <b>${escapeHtml(fallbackName)}</b>.\nTin nhắn từ nhóm sẽ xuất hiện tại đây.`
          : `✅ Đã tạo topic cho <b>${escapeHtml(fallbackName)}</b>.\nNhắn tin tại đây để chat với họ qua Zalo.`,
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

/** Render paginated group members selector for /admin. */
async function renderAdminMembers(
  upd: CallbackQueryContext,
  api: ZaloAPI,
  groupId: string,
  page: number,
): Promise<void> {
  const [appData, webInfo] = await Promise.all([
    appGetGroupInfo(groupId).catch(() => null),
    api.getGroupInfo(groupId).catch(() => null) as Promise<{ gridInfoMap?: Record<string, any> } | null>,
  ]);
  const webData = webInfo?.gridInfoMap?.[groupId] ?? null;

  if (!appData && !webData) {
    await upd.answer({ text: '❌ Không lấy được danh sách thành viên.', alert: true });
    return;
  }

  const rawMemList = appData?.memVerList ?? webData?.memVerList ?? [];
  const memberIds: string[] = Array.isArray(rawMemList) && rawMemList.length > 0
    ? rawMemList.map((m: string) => String(m).split('_')[0])
    : Array.isArray(webData?.memberIds)
      ? (webData.memberIds as unknown[]).map(String)
      : [];

  const totalPages = Math.max(1, Math.ceil(memberIds.length / ADMIN_MEMBERS_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = memberIds.slice(safePage * ADMIN_MEMBERS_PAGE_SIZE, (safePage + 1) * ADMIN_MEMBERS_PAGE_SIZE);
  const appNames = await appGetGroupMembersInfo(slice).catch(() => null);
  const adminIds = new Set<string>(Array.isArray(webData?.adminIds) ? (webData.adminIds as unknown[]).map(String) : []);
  const creatorId = webData?.creatorId ? String(webData.creatorId) : '';

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = slice.map((uid) => {
    const name = appNames?.get(uid) || userCache.getNameInGroup(uid, groupId) || userCache.getName(uid) || uid;
    if (name !== uid) userCache.saveForGroup(uid, name, groupId);
    const badge = uid === creatorId ? '👑 ' : adminIds.has(uid) ? '⭐ ' : '';
    return [BotKeyboard.callback(`${badge}${name.slice(0, 28)}`, `gm:select:${groupId}:${uid}`)];
  });

  if (totalPages > 1) {
    const nav: ReturnType<typeof BotKeyboard.callback>[] = [];
    if (safePage > 0) nav.push(BotKeyboard.callback('⬅️ Trước', `admin:members:${groupId}:${safePage - 1}`));
    nav.push(BotKeyboard.callback(`${safePage + 1}/${totalPages}`, `admin:members:${groupId}:${safePage}`));
    if (safePage + 1 < totalPages) nav.push(BotKeyboard.callback('Sau ➡️', `admin:members:${groupId}:${safePage + 1}`));
    rows.push(nav);
  }
  rows.push([BotKeyboard.callback('❌ Đóng', 'admin:close')]);

  await upd.answer({});
  await upd.editMessage({
    text: toMtcuteHtml(`👥 <b>Thành viên nhóm (${memberIds.length})</b> — Trang ${safePage + 1}/${totalPages}:`),
    replyMarkup: BotKeyboard.inline(rows),
  }).catch(() => undefined);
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
      await upd.editMessage({ text: '❌ Đã huỷ khởi động lại.' }).catch(() => undefined);
      return;
    }
    if (action === 'confirm') {
      if (!hasRestartSupervisor()) {
        await upd.answer({ text: 'Không có process supervisor.', alert: true });
        return;
      }
      await upd.answer({ text: 'Đang khởi động lại…' });
      await upd.editMessage({ text: '🔄 Bridge đang khởi động lại…' }).catch(() => undefined);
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
    await sendBotPlain(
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
      await upd.editMessage({ text: '❌ Đã huỷ rời nhóm.' }).catch(() => undefined);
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
      store.remove(topicId);
      await upd.client.toggleForumTopicClosed({
        chatId: config.telegram.groupId,
        topicId,
        closed: true,
      }).catch(() => undefined);
      await upd.answer({ text: '✅ Đã rời nhóm' });
      await upd.editMessage({
        text: toMtcuteHtml(`🚪 Đã rời nhóm <b>${escapeHtml(entry.name)}</b>.`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi rời nhóm: ${String(err)}`, alert: true }).catch(() => undefined);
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
        text: toMtcuteHtml(`✅ Đã gửi lời mời kết bạn tới <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>).`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // frq_pg:<page>
  dp.onCallbackQuery(filters.startsWith('frq_pg:'), async (upd) => {
    const page = Number((upd.dataStr ?? '').slice('frq_pg:'.length)) || 0;
    const view = await getFriendRequestsMessage(page);
    await upd.answer({});
    await upd.editMessage({
      text: toMtcuteHtml(view.text),
      ...(view.replyMarkup ? { replyMarkup: view.replyMarkup } : {}),
    }).catch(() => undefined);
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
      await upd.answer({ text: '✅ Đã tham gia nhóm!' });
      await upd.editMessage({
        text: toMtcuteHtml(`✅ Đã tham gia nhóm <code>${escapeHtml(groupId)}</code>.`),
      }).catch(() => undefined);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi tham gia nhóm: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // admin:...
  dp.onCallbackQuery(filters.startsWith('admin:'), async (upd) => {
    const parts = (upd.dataStr ?? '').split(':');
    const action = parts[1];
    if (action === 'close') {
      await upd.answer({});
      await upd.client.deleteMessagesById(upd.chat.id, [upd.messageId]).catch(() => undefined);
      return;
    }

    const api = await requireApi(upd, state);
    if (!api) return;
    const groupId = parts[2];
    if (!groupId) {
      await upd.answer({ text: '❌ Thiếu groupId.' });
      return;
    }

    try {
      if (action === 'members') {
        const page = Number(parts[3] ?? '0') || 0;
        await renderAdminMembers(upd, api, groupId, page);
        return;
      }

      if (action === 'pending') {
        const res = await api.getPendingGroupMembers(groupId);
        const users = res?.users ?? [];
        if (users.length === 0) {
          await upd.answer({ text: '📭 Không có thành viên chờ duyệt.' });
          return;
        }
        const rows = users.slice(0, 10).map((u) => {
          const name = u.dpn || u.uid;
          return [
            BotKeyboard.callback(`✅ ${name.slice(0, 16)}`, `admin:approve:${groupId}:${u.uid}`),
            BotKeyboard.callback('❌ Từ chối', `admin:reject_mem:${groupId}:${u.uid}`),
          ];
        });
        rows.push([BotKeyboard.callback('⬅️ Đóng', 'admin:close')]);
        await upd.answer({});
        await upd.editMessage({
          text: toMtcuteHtml(`📥 <b>Thành viên chờ duyệt (${users.length}):</b>`),
          replyMarkup: BotKeyboard.inline(rows),
        }).catch(() => undefined);
        return;
      }

      if (action === 'approve' || action === 'reject_mem') {
        const uid = parts[3];
        if (!uid) return;
        await api.reviewPendingMemberRequest({
          members: [uid],
          isApprove: action === 'approve',
        }, groupId);
        await upd.answer({
          text: action === 'approve' ? '✅ Đã duyệt thành viên.' : '❌ Đã từ chối thành viên.',
        });
        return;
      }

      if (action === 'link_on' || action === 'link_off') {
        if (action === 'link_on') {
          const res = await api.enableGroupLink(groupId);
          await upd.answer({ text: '🔗 Đã bật link mời.' });
          await sendBotHtml(
            config.telegram.groupId,
            `🔗 Link mời nhóm: ${escapeHtml(String((res as any)?.link ?? JSON.stringify(res)))}`,
          ).catch(() => undefined);
        } else {
          await api.disableGroupLink(groupId);
          await upd.answer({ text: '🚫 Đã tắt link mời.' });
        }
      }
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });

  // gm:<action>:<groupId>:<uid>
  dp.onCallbackQuery(filters.startsWith('gm:'), async (upd) => {
    const [, action, groupId, uid] = (upd.dataStr ?? '').split(':');
    const api = await requireApi(upd, state);
    if (!api || !groupId || !uid) return;

    const name = userCache.getNameInGroup(uid, groupId) || userCache.getName(uid) || uid;
    try {
      if (action === 'select') {
        await upd.answer({});
        await upd.editMessage({
          text: toMtcuteHtml(`👤 Thành viên: <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>)`),
          replyMarkup: BotKeyboard.inline([
            [
              BotKeyboard.callback('⭐ Bổ nhiệm phó nhóm', `gm:promote:${groupId}:${uid}`),
              BotKeyboard.callback('⬇️ Gỡ phó nhóm', `gm:demote:${groupId}:${uid}`),
            ],
            [
              BotKeyboard.callback('👢 Kick khỏi nhóm', `gm:kick:${groupId}:${uid}`),
              BotKeyboard.callback('🚫 Chặn khỏi nhóm', `gm:block:${groupId}:${uid}`),
            ],
            [BotKeyboard.callback('⬅️ Quay lại danh sách', `admin:members:${groupId}:0`)],
          ]),
        }).catch(() => undefined);
        return;
      }

      if (action === 'kick') {
        await api.removeUserFromGroup(uid, groupId);
        await upd.answer({ text: `✅ Đã kick ${name}` });
      } else if (action === 'promote') {
        await api.addGroupDeputy(uid, groupId);
        await upd.answer({ text: `⭐ Đã bổ nhiệm ${name}` });
      } else if (action === 'demote') {
        await api.removeGroupDeputy(uid, groupId);
        await upd.answer({ text: `⬇️ Đã gỡ quyền phó nhóm của ${name}` });
      } else if (action === 'block') {
        await api.addGroupBlockedMember(uid, groupId);
        await upd.answer({ text: `🚫 Đã chặn ${name}` });
      }
      await renderAdminMembers(upd, api, groupId, 0);
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi thao tác: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });
}
