import { filters, type Dispatcher, type MessageContext } from '@mtcute/dispatcher';
import { BotKeyboard } from '@mtcute/node';
import { ThreadType } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  friendsCache,
  groupsCache,
  msgStore,
  recallNotifiedStore,
  reactionEventDedupeStore,
  reactionSummaryStore,
  sentMsgStore,
  store,
  userCache,
  markRecalled,
  type TopicEntry,
} from '../store.js';
import { getAutoReplyState, setAutoReplyEnabled, AUTO_REPLY_COOLDOWN_MIN, AUTO_REPLY_MAX_PER_HOUR } from '../zalo/autoReply.js';
import { replayHistoryMessages, requestGroupHistory, resetMemberCacheLoaded } from '../zalo/handler.js';
import { triggerQRLogin } from '../zalo/client.js';
import { triggerAppLogin } from '../zalo/loginApp.js';
import {
  appGetGroupInfo,
  appGetGroupMembersInfo,
  appGetReceivedFriendRequests,
  appGetSentFriendRequests,
  invalidateAppSession,
} from '../zalo/appApi.js';
import { escapeHtml } from '../utils/format.js';
import { withZaloRetry } from '../utils/zaloRetry.js';
import { tgQueue } from '../utils/tgQueue.js';
import { triggerUpdateCheck } from '../updater.js';
import { startSetupWizard, hasActiveSetup } from './setupWizard.js';
import { getBotClient, isTelegramGroupAdmin } from './botClient.js';
import { uploadLocalFile } from './mediaSender.js';
import { getUserSelfId } from './userClient.js';
import {
  BRIDGE_START_TIME,
  buildTopicUrl,
  getReplyToMsgId,
  getTopicId,
  hasRestartSupervisor,
  normalizePhoneSearchQuery,
  requireTelegramOperator,
  sendBotHtml,
  sendBotPlain,
  type TelegramBridgeState,
} from './handlerContext.js';

export type LoginKind = 'web' | 'app';

export interface ActiveLoginSession {
  id: string;
  cancelled: boolean;
  requestedBy: number;
}

let qrLoginInProgress = false;
let appLoginInProgress = false;
let activeWebLoginSession: ActiveLoginSession | null = null;
let activeAppLoginSession: ActiveLoginSession | null = null;

export function getActiveLoginSession(kind: LoginKind): ActiveLoginSession | null {
  return kind === 'web' ? activeWebLoginSession : activeAppLoginSession;
}

function newLoginSession(requestedBy: number): ActiveLoginSession {
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    cancelled: false,
    requestedBy,
  };
}

/** Upload and send the Zalo login QR image with a cancel inline button. */
async function sendQrPhoto(
  chatId: number,
  threadId: number | undefined,
  imagePath: string,
  kind: LoginKind,
  sessionId: string,
): Promise<void> {
  const client = getBotClient();
  const uploaded = await uploadLocalFile(client, imagePath, 'zalo-qr.png');
  await tgQueue(() =>
    client.sendMedia(
      chatId,
      {
        type: 'photo',
        file: uploaded,
        caption: '📱 Mở ứng dụng Zalo → Cài đặt → Quét mã QR để đăng nhập.',
      },
      {
        ...(threadId ? { replyTo: threadId } : {}),
        replyMarkup: BotKeyboard.inline([[
          BotKeyboard.callback('🛑 Dừng phiên đăng nhập', `login_cancel:${kind}:${sessionId}`),
        ]]),
      },
    ),
  );
}

/** Run the Zalo Web QR login flow asynchronously outside handler dispatch latency. */
function startWebQrLogin(
  chatId: number,
  threadId: number | undefined,
  requestedBy: number,
  onLogin: (api: ZaloAPI) => void,
): void {
  if (qrLoginInProgress) {
    void sendBotPlain(chatId, '⏳ Đang có phiên đăng nhập Web đang chạy. Vui lòng chờ...', { replyTo: threadId });
    return;
  }
  if (appLoginInProgress) {
    void sendBotPlain(chatId, '⏳ Đang có phiên đăng nhập App đang chạy. Vui lòng chờ...', { replyTo: threadId });
    return;
  }

  qrLoginInProgress = true;
  const session = newLoginSession(requestedBy);
  activeWebLoginSession = session;

  void (async () => {
    try {
      await sendBotPlain(chatId, '🔄 Đang tạo mã QR Zalo (Web)...', { replyTo: threadId });
      const newApi = await triggerQRLogin({
        onQRReady: async (imagePath) => {
          await sendQrPhoto(chatId, threadId, imagePath, 'web', session.id);
        },
        onScanned: async () => {
          await sendBotPlain(chatId, '✅ Đã quét! Đang hoàn tất đăng nhập...', { replyTo: threadId });
        },
        onSuccess: async () => {
          await sendBotPlain(chatId, '🎉 Đăng nhập Zalo thành công! Bridge đang hoạt động.', { replyTo: threadId });
        },
      });
      onLogin(newApi);
    } catch (err) {
      if (session.cancelled) return;
      await sendBotPlain(chatId, `❌ Đăng nhập thất bại: ${String(err)}`, { replyTo: threadId }).catch(() => undefined);
    } finally {
      qrLoginInProgress = false;
      if (activeWebLoginSession === session) activeWebLoginSession = null;
    }
  })();
}

/** Extract space-trimmed argument text after the /command prefix. */
function getCommandArg(msg: MessageContext): string {
  return (msg.text ?? '').replace(/^\/\S+(?:\s+|$)/, '').trim();
}

let _friendsSync: Promise<void> | null = null;
let _groupsSync: Promise<void> | null = null;

async function refreshFriendsCache(api: ZaloAPI, force = false): Promise<void> {
  if (!force && friendsCache.isFresh()) return;
  if (_friendsSync) return _friendsSync;
  _friendsSync = (async () => {
    const friends = await api.getAllFriends().catch(() => null as any);
    if (!Array.isArray(friends)) return;
    friendsCache.set(friends.map((f: any) => ({
      userId: String(f.userId ?? f.uid ?? ''),
      displayName: String(f.displayName ?? f.zaloName ?? f.username ?? f.userId ?? ''),
      avatar: f.avatar,
    })).filter((f) => f.userId));
    for (const f of friendsCache.search('', Number.MAX_SAFE_INTEGER)) {
      userCache.save(f.userId, f.displayName);
    }
  })().finally(() => { _friendsSync = null; });
  return _friendsSync;
}

async function refreshGroupsCache(api: ZaloAPI, force = false): Promise<void> {
  if (!force && groupsCache.isFresh()) return;
  if (_groupsSync) return _groupsSync;
  _groupsSync = (async () => {
    const groupsResp = await api.getAllGroups().catch(() => null as any);
    const gIds = Object.keys(groupsResp?.gridVerMap ?? {});
    if (gIds.length === 0) return;
    const gList: Array<{ groupId: string; name: string; totalMember: number }> = [];
    for (let i = 0; i < gIds.length; i += 20) {
      const batch = gIds.slice(i, i + 20);
      const info = await api.getGroupInfo(batch).catch(() => null) as any;
      const map = info?.gridInfoMap ?? {};
      for (const gid of batch) {
        const g = map[gid];
        const tid = store.getTopicByZalo(gid, ThreadType.Group);
        const mappedName = tid ? store.getEntryByTopic(tid)?.name : undefined;
        if (g) {
          gList.push({
            groupId: gid,
            name: String(g.name || mappedName || gid),
            totalMember: Number(g.totalMember ?? 0),
          });
        } else if (mappedName) {
          gList.push({ groupId: gid, name: mappedName, totalMember: 0 });
        }
      }
    }
    if (gList.length > 0) groupsCache.set(gList);
  })().finally(() => { _groupsSync = null; });
  return _groupsSync;
}

/** Guard helper for commands that must run inside a mapped topic in the bridge group. */
async function requireMappedTopic(
  msg: MessageContext,
  state: TelegramBridgeState,
  opts?: { groupOnly?: boolean },
): Promise<{ topicId: number; entry: TopicEntry; api: ZaloAPI } | null> {
  if (msg.chat.id !== config.telegram.groupId) return null;
  const topicId = getTopicId(msg);
  if (!topicId) {
    await sendBotPlain(config.telegram.groupId, '⚠️ Hãy chạy lệnh này trong topic của một cuộc trò chuyện.').catch(() => undefined);
    return null;
  }
  const entry = store.getEntryByTopic(topicId);
  if (!entry) {
    await sendBotPlain(config.telegram.groupId, '❌ Topic này chưa được map.', { replyTo: topicId }).catch(() => undefined);
    return null;
  }
  if (opts?.groupOnly && entry.type !== ThreadType.Group) {
    await sendBotPlain(config.telegram.groupId, '❌ Topic này không phải nhóm Zalo.', { replyTo: topicId }).catch(() => undefined);
    return null;
  }
  if (!state.currentApi) {
    await sendBotPlain(config.telegram.groupId, '❌ Zalo chưa kết nối.', { replyTo: topicId }).catch(() => undefined);
    return null;
  }
  return { topicId, entry, api: state.currentApi };
}

/** Send long HTML response split into Telegram-safe <= 3900-char chunks. */
async function sendLongHtml(chatId: number, htmlText: string, threadId?: number): Promise<void> {
  if (htmlText.length <= 3900) {
    await sendBotHtml(chatId, htmlText, { replyTo: threadId, disableWebPreview: true });
    return;
  }
  const lines = htmlText.split('\n');
  let chunk = '';
  for (const line of lines) {
    if (chunk.length + line.length + 1 > 3800 && chunk) {
      await sendBotHtml(chatId, chunk, { replyTo: threadId, disableWebPreview: true });
      chunk = line;
    } else {
      chunk = chunk ? `${chunk}\n${line}` : line;
    }
  }
  if (chunk) {
    await sendBotHtml(chatId, chunk, { replyTo: threadId, disableWebPreview: true });
  }
}

export interface FriendRequestsView {
  text: string;
  replyMarkup?: ReturnType<typeof BotKeyboard.inline>;
}

const FRQ_PAGE_SIZE = 5;

/** Build paginated friend-requests message HTML & inline action buttons. */
export async function getFriendRequestsMessage(page = 0): Promise<FriendRequestsView> {
  const [received, sentRaw] = await Promise.all([
    appGetReceivedFriendRequests(200, 0).catch(() => [] as any[]),
    appGetSentFriendRequests(200, 0).catch(() => ({} as Record<string, any>)),
  ]);

  const sentList = Array.isArray(sentRaw)
    ? sentRaw
    : Object.entries(sentRaw ?? {}).map(([uid, info]) => ({ userId: uid, ...(info as object) }));

  if (received.length === 0 && sentList.length === 0) {
    return {
      text: '📭 Không có lời mời kết bạn nào đang chờ (hoặc cần đăng nhập bằng <code>/loginapp</code> để lấy danh sách đầy đủ).',
    };
  }

  const lines: string[] = [
    `🤝 <b>Lời mời kết bạn</b> — Nhận: <b>${received.length}</b> | Đã gửi: <b>${sentList.length}</b>`,
    '',
  ];

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = [];
  const totalPages = Math.max(1, Math.ceil(Math.max(received.length, sentList.length) / FRQ_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * FRQ_PAGE_SIZE;

  const recSlice = received.slice(start, start + FRQ_PAGE_SIZE);
  if (recSlice.length > 0) {
    lines.push('📥 <b>Đã nhận:</b>');
    for (const r of recSlice) {
      const uid = String(r.userId ?? r.uid ?? '');
      const name = escapeHtml(String(r.displayName ?? r.zaloName ?? uid));
      const msg = r.message ? ` — "${escapeHtml(String(r.message))}"` : '';
      lines.push(`• <b>${name}</b> (<code>${escapeHtml(uid)}</code>)${msg}`);
      if (uid) {
        rows.push([
          BotKeyboard.callback(`✅ Đồng ý (${String(r.displayName ?? uid).slice(0, 14)})`, `afr:${uid}`),
          BotKeyboard.callback('❌ Từ chối', `afr:reject:${uid}`),
        ]);
      }
    }
    lines.push('');
  }

  const sentSlice = sentList.slice(start, start + FRQ_PAGE_SIZE);
  if (sentSlice.length > 0) {
    lines.push('📤 <b>Đã gửi:</b>');
    for (const s of sentSlice) {
      const uid = String((s as any).userId ?? (s as any).uid ?? '');
      const name = escapeHtml(String((s as any).displayName ?? (s as any).zaloName ?? uid));
      lines.push(`• <b>${name}</b> (<code>${escapeHtml(uid)}</code>)`);
      if (uid) {
        rows.push([BotKeyboard.callback(`🗑 Thu hồi (${String((s as any).displayName ?? uid).slice(0, 18)})`, `ufr:${uid}`)]);
      }
    }
  }

  if (totalPages > 1) {
    const nav: ReturnType<typeof BotKeyboard.callback>[] = [];
    if (safePage > 0) nav.push(BotKeyboard.callback('⬅️ Trước', `frq_pg:${safePage - 1}`));
    nav.push(BotKeyboard.callback(`${safePage + 1}/${totalPages}`, `frq_pg:${safePage}`));
    if (safePage + 1 < totalPages) nav.push(BotKeyboard.callback('Sau ➡️', `frq_pg:${safePage + 1}`));
    rows.push(nav);
  }

  return {
    text: lines.join('\n'),
    ...(rows.length > 0 ? { replyMarkup: BotKeyboard.inline(rows) } : {}),
  };
}

/** Register all Telegram slash commands on the mtcute Dispatcher. */
export function registerCommands(dp: Dispatcher, state: TelegramBridgeState): void {
  // /login & /loginweb
  dp.onNewMessage(filters.command(['login', 'loginweb']), async (msg) => {
    const isPrivate = msg.chat.type === 'user';
    const isFromGroup = msg.chat.id === config.telegram.groupId;
    if (!isPrivate && !isFromGroup) return;
    if (!await requireTelegramOperator(msg, 'đăng nhập lại Zalo')) return;
    const cmd = msg.command[0]?.toLowerCase() ?? 'login';
    const threadId = isFromGroup ? getTopicId(msg) : undefined;
    startWebQrLogin(msg.chat.id, threadId, msg.sender.id, (newApi) => {
      state.currentApi = newApi;
      if (cmd === 'loginweb') resetMemberCacheLoaded();
      void Promise.resolve(state.onZaloLogin(newApi)).catch((e: unknown) => console.error(`[/${cmd}] onZaloLogin error:`, e));
    });
  });

  // /loginapp
  dp.onNewMessage(filters.command('loginapp'), async (msg) => {
    const isPrivate = msg.chat.type === 'user';
    const isFromGroup = msg.chat.id === config.telegram.groupId;
    if (!isPrivate && !isFromGroup) return;
    if (!await requireTelegramOperator(msg, 'đăng nhập lại Zalo')) return;
    const chatId = msg.chat.id;
    const threadId = isFromGroup ? getTopicId(msg) : undefined;

    if (appLoginInProgress) {
      await sendBotPlain(chatId, '⏳ Đang có phiên đăng nhập App đang chạy. Vui lòng chờ...', { replyTo: threadId });
      return;
    }
    if (qrLoginInProgress) {
      await sendBotPlain(chatId, '⏳ Đang có phiên đăng nhập Web đang chạy. Vui lòng chờ...', { replyTo: threadId });
      return;
    }

    appLoginInProgress = true;
    const session = newLoginSession(msg.sender.id);
    activeAppLoginSession = session;

    void (async () => {
      try {
        await sendBotPlain(chatId, '🔄 Đang tạo mã QR Zalo (PC App API)...', { replyTo: threadId });
        const newApi = await triggerAppLogin({
          onQRReady: async (imagePath) => {
            await sendQrPhoto(chatId, threadId, imagePath, 'app', session.id);
          },
          onScanned: async () => {
            await sendBotPlain(chatId, '✅ Đã quét! Đang lấy thông tin đăng nhập...', { replyTo: threadId });
          },
          onSuccess: async () => {
            await sendBotPlain(chatId, '🎉 Đăng nhập Zalo (App API) thành công! Bridge đang hoạt động.', { replyTo: threadId });
          },
        });
        invalidateAppSession();
        resetMemberCacheLoaded();
        state.currentApi = newApi;
        void Promise.resolve(state.onZaloLogin(newApi)).catch((e: unknown) => console.error('[/loginapp] onZaloLogin error:', e));
      } catch (err) {
        if (session.cancelled) return;
        await sendBotPlain(chatId, `❌ Đăng nhập App thất bại: ${String(err)}`, { replyTo: threadId }).catch(() => undefined);
      } finally {
        appLoginInProgress = false;
        if (activeAppLoginSession === session) activeAppLoginSession = null;
      }
    })();
  });

  // /restart
  dp.onNewMessage(filters.command('restart'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const threadId = getTopicId(msg);
    if (!await isTelegramGroupAdmin(msg.sender.id, getBotClient())) {
      await sendBotPlain(config.telegram.groupId, '⛔ Chỉ admin Telegram mới có thể khởi động lại bridge.', { replyTo: threadId });
      return;
    }
    if (!hasRestartSupervisor()) {
      await sendBotHtml(
        config.telegram.groupId,
        '⚠️ Không có process supervisor. Hãy chạy bridge bằng <code>./run.sh</code> rồi thử lại.',
        { replyTo: threadId },
      );
      return;
    }
    await sendBotPlain(config.telegram.groupId, '⚠️ Khởi động lại bridge? Bot sẽ gián đoạn vài giây.', {
      replyTo: threadId,
      replyMarkup: BotKeyboard.inline([[
        BotKeyboard.callback('🔄 Khởi động lại', `restart:confirm:${msg.sender.id}`),
        BotKeyboard.callback('❌ Huỷ', `restart:cancel:${msg.sender.id}`),
      ]]),
    });
  });

  // /setup
  dp.onNewMessage(filters.command('setup'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const threadId = getTopicId(msg);
    if (!await isTelegramGroupAdmin(msg.sender.id, getBotClient())) {
      await sendBotPlain(config.telegram.groupId, '⛔ Chỉ admin Telegram mới có thể cấu hình bridge.', { replyTo: threadId });
      return;
    }
    if (hasActiveSetup(msg.sender.id)) {
      await sendBotPlain(config.telegram.groupId, '⚙️ Đang có phiên cấu hình — hoàn tất nó trước (hoặc bấm Huỷ).', { replyTo: threadId });
      return;
    }
    await sendBotPlain(
      config.telegram.groupId,
      '⚙️ Bắt đầu cấu hình bridge. Trả lời từng bước — các biến boolean dùng nút bấm, các biến khác nhập tin nhắn trong nhóm.',
      { replyTo: threadId },
    );
    await startSetupWizard(msg.sender.id, threadId);
  });

  // /topic
  dp.onNewMessage(filters.command('topic'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const arg = getCommandArg(msg).toLowerCase();

    if (arg === 'list' || (!topicId && !arg)) {
      const entries = store.all();
      if (entries.length === 0) {
        await sendBotPlain(config.telegram.groupId, '📭 Chưa có topic nào.', { replyTo: topicId });
        return;
      }
      const lines = entries.map((e, i) => {
        const kind = e.type === ThreadType.Group ? '👥' : '👤';
        return `${i + 1}. ${kind} <a href="${buildTopicUrl(e.topicId)}">${escapeHtml(e.name)}</a> — <code>${escapeHtml(e.zaloId)}</code>`;
      });
      await sendLongHtml(config.telegram.groupId, `📋 <b>Danh sách topic (${entries.length}):</b>\n\n${lines.join('\n')}`, topicId);
      return;
    }

    if (!topicId) {
      await sendBotHtml(config.telegram.groupId, '⚠️ Dùng <code>/topic list</code> ở General hoặc chạy <code>/topic info</code> / <code>/topic delete</code> trong topic.');
      return;
    }
    const entry = store.getEntryByTopic(topicId);
    if (!entry) {
      await sendBotPlain(config.telegram.groupId, '❌ Topic này chưa được map.', { replyTo: topicId });
      return;
    }

    if (arg === 'delete') {
      store.remove(topicId);
      await getBotClient().toggleForumTopicClosed({
        chatId: config.telegram.groupId,
        topicId,
        closed: true,
      }).catch(() => undefined);
      await sendBotHtml(config.telegram.groupId, `🗑 Đã xoá mapping cho <b>${escapeHtml(entry.name)}</b>.`, { replyTo: topicId });
      return;
    }

    await sendBotHtml(
      config.telegram.groupId,
      [
        `📌 <b>Thông tin topic</b>`,
        `• Tên: <b>${escapeHtml(entry.name)}</b>`,
        `• Loại: ${entry.type === ThreadType.Group ? '👥 Nhóm' : '👤 Cá nhân'}`,
        `• Zalo ID: <code>${escapeHtml(entry.zaloId)}</code>`,
        `• Topic ID: <code>${entry.topicId}</code>`,
      ].join('\n'),
      { replyTo: topicId },
    );
  });

  // /group_info & /group_infoall
  dp.onNewMessage(filters.command(['group_info', 'group_infoall']), async (msg) => {
    const ctx = await requireMappedTopic(msg, state, { groupOnly: true });
    if (!ctx) return;
    const includeMembers = msg.command[0]?.toLowerCase() === 'group_infoall';
    const { topicId, entry, api } = ctx;
    const groupId = entry.zaloId;

    const appData = await appGetGroupInfo(groupId).catch(() => null);
    const webInfo = (!appData || includeMembers)
      ? await api.getGroupInfo(groupId).catch(() => null) as { gridInfoMap?: Record<string, any> } | null
      : null;
    const webData = webInfo?.gridInfoMap?.[groupId] ?? null;

    if (!appData && !webData) {
      await sendBotPlain(config.telegram.groupId, '❌ Không lấy được thông tin nhóm từ Zalo.', { replyTo: topicId });
      return;
    }

    const rawMemList = appData?.memVerList ?? webData?.memVerList ?? [];
    const memberIds: string[] = Array.isArray(rawMemList) && rawMemList.length > 0
      ? rawMemList.map((m: string) => String(m).split('_')[0])
      : Array.isArray(webData?.memberIds)
        ? (webData.memberIds as unknown[]).map(String)
        : [];
    const adminIds = new Set<string>(Array.isArray(webData?.adminIds) ? (webData.adminIds as unknown[]).map(String) : []);
    const creatorId = webData?.creatorId ? String(webData.creatorId) : '';
    const groupName = appData?.name || webData?.name || entry.name;
    const totalMember = appData?.totalMember ?? webData?.totalMember ?? memberIds.length;

    const lines = [
      `👥 <b>${escapeHtml(groupName)}</b>`,
      `• Zalo ID: <code>${escapeHtml(groupId)}</code>`,
      `• Thành viên: <b>${totalMember}</b>`,
    ];
    if (creatorId) {
      lines.push(`• Trưởng nhóm: <b>${escapeHtml(userCache.getName(creatorId) || creatorId)}</b> (<code>${escapeHtml(creatorId)}</code>)`);
    }
    if (adminIds.size > 0) {
      const admins = [...adminIds].map((id) => escapeHtml(userCache.getName(id) || id));
      lines.push(`• Phó nhóm: ${admins.join(', ')}`);
    }
    if (webData?.desc) {
      lines.push(`• Mô tả: ${escapeHtml(String(webData.desc))}`);
    }

    if (includeMembers && memberIds.length > 0) {
      const appNames = await appGetGroupMembersInfo(memberIds).catch(() => null);
      lines.push('', `📋 <b>Danh sách thành viên (${memberIds.length}):</b>`);
      for (const uid of memberIds) {
        const name = appNames?.get(uid) || userCache.getNameInGroup(uid, groupId) || userCache.getName(uid) || uid;
        if (name !== uid) userCache.saveForGroup(uid, name, groupId);
        const role = uid === creatorId ? ' 👑' : adminIds.has(uid) ? ' ⭐' : '';
        lines.push(`• ${escapeHtml(name)}${role} (<code>${escapeHtml(uid)}</code>)`);
      }
    }

    await sendLongHtml(config.telegram.groupId, lines.join('\n'), topicId);
  });

  // /history [count]
  dp.onNewMessage(filters.command('history'), async (msg) => {
    const ctx = await requireMappedTopic(msg, state, { groupOnly: true });
    if (!ctx) return;
    const rawCount = parseInt(getCommandArg(msg), 10);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.min(rawCount, 100) : 20;

    await sendBotPlain(config.telegram.groupId, `⏳ Đang lấy tối đa ${count} tin nhắn gần nhất...`, { replyTo: ctx.topicId });
    try {
      const msgs = await requestGroupHistory(ctx.api, ctx.entry.zaloId, count);
      const targetMsgs = msgs.filter((m) => m.threadId === ctx.entry.zaloId);
      if (targetMsgs.length === 0) {
        await sendBotPlain(config.telegram.groupId, '📭 Không tìm thấy tin nhắn lịch sử cho nhóm này.', { replyTo: ctx.topicId });
        return;
      }
      const processed = await replayHistoryMessages(targetMsgs);
      await sendBotPlain(config.telegram.groupId, `✅ Đã đồng bộ lại ${processed} tin nhắn lịch sử.`, { replyTo: ctx.topicId });
    } catch (err) {
      await sendBotPlain(config.telegram.groupId, `❌ Lỗi lấy lịch sử: ${String(err)}`, { replyTo: ctx.topicId });
    }
  });

  // /autoreply [on <msg>|off|status]
  dp.onNewMessage(filters.command('autoreply'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const arg = getCommandArg(msg);
    const lower = arg.toLowerCase();

    if (lower === 'off') {
      const s = setAutoReplyEnabled(false);
      await sendBotHtml(config.telegram.groupId, `🔕 Đã <b>tắt</b> tự động trả lời DM.\nNội dung lưu: <i>${escapeHtml(s.message || '(trống)')}</i>`, { replyTo: topicId });
      return;
    }

    if (lower === 'on' || lower.startsWith('on ')) {
      const text = arg.slice(2).trim();
      const prev = getAutoReplyState();
      if (!text && !prev.message.trim()) {
        await sendBotHtml(config.telegram.groupId, '⚠️ Hãy nhập nội dung: <code>/autoreply on Tôi đang bận, sẽ trả lời sau</code>', { replyTo: topicId });
        return;
      }
      const s = setAutoReplyEnabled(true, text || undefined);
      await sendBotHtml(
        config.telegram.groupId,
        `🔔 Đã <b>bật</b> tự động trả lời DM:\n"<i>${escapeHtml(s.message)}</i>"\n\n🛡 Cooldown: ${AUTO_REPLY_COOLDOWN_MIN} phút/người, tối đa ${AUTO_REPLY_MAX_PER_HOUR} lần/giờ.`,
        { replyTo: topicId },
      );
      return;
    }

    const s = getAutoReplyState();
    await sendBotHtml(
      config.telegram.groupId,
      [
        `🤖 <b>Auto-Reply DM:</b> ${s.enabled ? '🟢 Đang bật' : '🔴 Đang tắt'}`,
        `• Nội dung: <i>${escapeHtml(s.message || '(chưa đặt)')}</i>`,
        `• Dùng: <code>/autoreply on &lt;nội dung&gt;</code> hoặc <code>/autoreply off</code>`,
      ].join('\n'),
      { replyTo: topicId },
    );
  });

  // /recall
  dp.onNewMessage(filters.command('recall'), async (msg) => {
    const ctx = await requireMappedTopic(msg, state);
    if (!ctx) return;
    const replyToMsgId = getReplyToMsgId(msg);
    if (!replyToMsgId) {
      await sendBotPlain(config.telegram.groupId, '⚠️ Hãy reply tin nhắn bạn đã gửi để thu hồi bằng /recall.', { replyTo: ctx.topicId });
      return;
    }
    const info = sentMsgStore.get(replyToMsgId);
    const quote = msgStore.getQuote(replyToMsgId);
    const msgId = quote?.msgId ?? (info?.msgIds[0] !== undefined ? String(info.msgIds[0]) : '');
    const cliMsgId = quote?.cliMsgId ?? '';
    if (!info || !msgId || !cliMsgId || cliMsgId === '0') {
      await sendBotPlain(config.telegram.groupId, '❌ Chỉ có thể thu hồi tin nhắn của chính bạn đã xác nhận gửi lên Zalo.', { replyTo: ctx.topicId });
      return;
    }
    try {
      await withZaloRetry(
        () => ctx.api.undo({ msgId, cliMsgId }, info.zaloId, info.threadType),
        'undo',
      );
      markRecalled(msgId);
      await getBotClient().deleteMessagesById(config.telegram.groupId, [replyToMsgId]).catch(() => undefined);
      await sendBotPlain(config.telegram.groupId, '🗑 Đã thu hồi tin nhắn trên Zalo.', { replyTo: ctx.topicId });
    } catch (err) {
      await sendBotPlain(config.telegram.groupId, `❌ Không thể thu hồi: ${String(err)}`, { replyTo: ctx.topicId });
    }
  });

  // /search <tên, @username hoặc SĐT>
  dp.onNewMessage(filters.command('search'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const query = getCommandArg(msg);
    if (!query) {
      await sendBotHtml(config.telegram.groupId, '⚠️ Dùng: <code>/search &lt;tên bạn bè / nhóm / @username / SĐT&gt;</code>', { replyTo: topicId });
      return;
    }

    if (state.currentApi) {
      await Promise.all([refreshFriendsCache(state.currentApi), refreshGroupsCache(state.currentApi)]);
    }

    const friends = friendsCache.search(query, 8);
    const groups = groupsCache.search(query, 8);
    const phone = normalizePhoneSearchQuery(query);
    let directUser: { uid: string; display_name?: string; zalo_name?: string; via: 'phone' | 'username' } | null = null;

    if (state.currentApi) {
      try {
        const res = phone
          ? await state.currentApi.findUser(phone)
          : (!/\s/.test(query) ? await state.currentApi.findUserByUsername(query.replace(/^@/, '')) : null);
        if (res?.uid) {
          userCache.save(String(res.uid), res.display_name || res.zalo_name || query);
          directUser = { ...res, uid: String(res.uid), via: phone ? 'phone' : 'username' };
        }
      } catch { /* ignore not found */ }
    }

    const lines: string[] = [`🔍 <b>Kết quả tìm kiếm cho</b> "<i>${escapeHtml(query)}</i>":`];
    const rows: Parameters<typeof BotKeyboard.inline>[0] = [];

    if (directUser) {
      const pname = directUser.display_name || directUser.zalo_name || phone || query;
      const label = directUser.via === 'phone' ? '📱 <b>Tìm theo SĐT:</b>' : '🔎 <b>Tìm theo username:</b>';
      const existingTopic = store.getTopicByZalo(directUser.uid, ThreadType.User);
      lines.push('', `${label} ${escapeHtml(pname)} (<code>${escapeHtml(directUser.uid)}</code>)`);
      rows.push([
        existingTopic !== undefined
          ? BotKeyboard.url(`💬 Nhắn ${pname.slice(0, 14)} ✅`, buildTopicUrl(existingTopic))
          : BotKeyboard.callback(`💬 Nhắn ${pname.slice(0, 14)}`, `sc:${directUser.uid}`),
        BotKeyboard.callback('➕ Kết bạn', `af:${directUser.uid}`),
      ]);
    }
    if (friends.length > 0) {
      lines.push('', `👤 <b>Bạn bè (${friends.length}):</b>`);
      for (const f of friends) {
        const existingTopic = store.getTopicByZalo(f.userId, ThreadType.User);
        lines.push(`• ${escapeHtml(f.displayName)} (<code>${escapeHtml(f.userId)}</code>)`);
        rows.push([
          existingTopic !== undefined
            ? BotKeyboard.url(`👤 ${f.displayName.slice(0, 24)} ✅`, buildTopicUrl(existingTopic))
            : BotKeyboard.callback(`👤 ${f.displayName.slice(0, 24)}`, `sc:${f.userId}`),
        ]);
      }
    }
    if (groups.length > 0) {
      lines.push('', `👥 <b>Nhóm (${groups.length}):</b>`);
      for (const g of groups) {
        const existingTopic = store.getTopicByZalo(g.groupId, ThreadType.Group);
        lines.push(`• ${escapeHtml(g.name)} (<code>${escapeHtml(g.groupId)}</code>)`);
        rows.push([
          existingTopic !== undefined
            ? BotKeyboard.url(`👥 ${g.name.slice(0, 24)} ✅`, buildTopicUrl(existingTopic))
            : BotKeyboard.callback(`👥 ${g.name.slice(0, 24)}`, `sg:${g.groupId}`),
        ]);
      }
    }

    if (!directUser && friends.length === 0 && groups.length === 0) {
      await sendBotPlain(config.telegram.groupId, `🔍 Không tìm thấy kết quả cho "${query}".`, { replyTo: topicId });
      return;
    }

    await sendBotHtml(config.telegram.groupId, lines.join('\n'), {
      replyTo: topicId,
      replyMarkup: BotKeyboard.inline(rows.slice(0, 12)),
    });
  });

  // /addgroup [tên nhóm]
  dp.onNewMessage(filters.command('addgroup'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const query = getCommandArg(msg);
    if (state.currentApi) await refreshGroupsCache(state.currentApi);
    const groups = groupsCache.search(query, 12);
    if (groups.length === 0) {
      await sendBotPlain(config.telegram.groupId, '📭 Không có nhóm nào khớp (hãy chạy /seed nếu danh sách nhóm trống).', { replyTo: topicId });
      return;
    }
    const rows = groups.map((g) => [BotKeyboard.callback(`👥 ${g.name.slice(0, 30)}`, `sg:${g.groupId}`)]);
    await sendBotHtml(
      config.telegram.groupId,
      `👥 <b>Chọn nhóm để mở topic (${groups.length}):</b>`,
      { replyTo: topicId, replyMarkup: BotKeyboard.inline(rows) },
    );
  });

  // /addfriend <SĐT>
  dp.onNewMessage(filters.command('addfriend'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    if (!state.currentApi) {
      await sendBotPlain(config.telegram.groupId, '❌ Zalo chưa kết nối.', { replyTo: topicId });
      return;
    }
    const raw = getCommandArg(msg);
    const [phoneRaw] = raw.split(/\s+/, 1);
    const phone = normalizePhoneSearchQuery(phoneRaw ?? '');
    if (!phone) {
      await sendBotHtml(config.telegram.groupId, '⚠️ Dùng: <code>/addfriend &lt;SĐT&gt;</code>', { replyTo: topicId });
      return;
    }
    try {
      const user = await state.currentApi.findUser(phone);
      if (!user?.uid) {
        await sendBotPlain(config.telegram.groupId, `❌ Không tìm thấy tài khoản Zalo với SĐT ${phone}.`, { replyTo: topicId });
        return;
      }
      const uid = String(user.uid);
      const name = user.display_name || user.zalo_name || phone;
      userCache.save(uid, name);
      await sendBotHtml(
        config.telegram.groupId,
        `👤 Tìm thấy: <b>${escapeHtml(name)}</b> (<code>${escapeHtml(uid)}</code>)`,
        {
          replyTo: topicId,
          replyMarkup: BotKeyboard.inline([[
            BotKeyboard.callback('➕ Gửi lời mời kết bạn', `af:${uid}`),
            BotKeyboard.callback('💬 Mở chat', `sc:${uid}`),
          ]]),
        },
      );
    } catch (err) {
      await sendBotPlain(config.telegram.groupId, `❌ Lỗi tìm SĐT: ${String(err)}`, { replyTo: topicId });
    }
  });

  // /friendrequests
  dp.onNewMessage(filters.command('friendrequests'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const view = await getFriendRequestsMessage(0);
    await sendBotHtml(config.telegram.groupId, view.text, {
      replyTo: topicId,
      replyMarkup: view.replyMarkup,
    });
  });

  // /joingroup <link>
  dp.onNewMessage(filters.command('joingroup'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    if (!state.currentApi) {
      await sendBotPlain(config.telegram.groupId, '❌ Zalo chưa kết nối.', { replyTo: topicId });
      return;
    }
    const link = getCommandArg(msg);
    if (!link) {
      await sendBotHtml(config.telegram.groupId, '⚠️ Dùng: <code>/joingroup &lt;link nhóm Zalo&gt;</code>', { replyTo: topicId });
      return;
    }
    try {
      const info = await state.currentApi.getGroupLinkInfo({ link });
      const groupId = String(info.groupId ?? '');
      if (!groupId) {
        await sendBotPlain(config.telegram.groupId, '❌ Không đọc được thông tin link nhóm.', { replyTo: topicId });
        return;
      }
      await sendBotHtml(
        config.telegram.groupId,
        [
          `👥 <b>${escapeHtml(info.name || groupId)}</b>`,
          `• ID: <code>${escapeHtml(groupId)}</code>`,
          `• Thành viên: <b>${info.totalMember ?? '?'}</b>`,
        ].join('\n'),
        {
          replyTo: topicId,
          replyMarkup: BotKeyboard.inline([[BotKeyboard.callback('✅ Tham gia nhóm', `jgi:${groupId}`)]]),
        },
      );
    } catch (err) {
      await sendBotPlain(config.telegram.groupId, `❌ Không thể kiểm tra link nhóm: ${String(err)}`, { replyTo: topicId });
    }
  });

  // /leavegroup
  dp.onNewMessage(filters.command('leavegroup'), async (msg) => {
    const ctx = await requireMappedTopic(msg, state, { groupOnly: true });
    if (!ctx) return;
    await sendBotHtml(
      config.telegram.groupId,
      `⚠️ Xác nhận rời nhóm Zalo <b>${escapeHtml(ctx.entry.name)}</b> và đóng topic này?`,
      {
        replyTo: ctx.topicId,
        replyMarkup: BotKeyboard.inline([[
          BotKeyboard.callback('🚪 Xác nhận rời nhóm', `lg:${ctx.topicId}`),
          BotKeyboard.callback('❌ Huỷ', 'lg:cancel'),
        ]]),
      },
    );
  });

  // /status
  dp.onNewMessage(filters.command('status'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    const uptimeSec = Math.floor((Date.now() - BRIDGE_START_TIME) / 1000);
    const hrs = Math.floor(uptimeSec / 3600);
    const mins = Math.floor((uptimeSec % 3600) / 60);
    const secs = uptimeSec % 60;
    const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    const userSelfId = getUserSelfId();
    const tStats = store.stats();
    const mStats = msgStore.stats();

    let zaloStatus = '🔴 Chưa kết nối';
    if (state.currentApi) {
      try {
        const uid = state.currentApi.getOwnId();
        zaloStatus = `🟢 Đang kết nối (<code>${escapeHtml(uid)}</code>)`;
      } catch {
        zaloStatus = '🟡 Đã khởi tạo (chưa xác định UID)';
      }
    }

    const lines = [
      '📊 <b>Trạng thái Zalo ↔ Telegram Bridge</b>',
      '',
      `• Zalo: ${zaloStatus}`,
      `• Telegram Bot: 🟢 mtcute MTProto (2 GB native)`,
      `• User-bot: ${userSelfId ? `🟢 Đã kết nối (<code>${userSelfId}</code>)` : '⚪ Không bật'}`,
      `• Uptime: <code>${hrs}h ${mins}m ${secs}s</code>`,
      `• RAM (RSS): <code>${memMb} MB</code>`,
      `• Topics: <b>${tStats.topics}</b> | Bạn bè: <b>${friendsCache.stats().count}</b> | Nhóm: <b>${groupsCache.stats().count}</b>`,
      `• Cache: msg=${mStats.cacheSize}, sent=${sentMsgStore.stats().entries}, react=${reactionSummaryStore.stats().entries}/${reactionEventDedupeStore.stats().entries}, recall=${recallNotifiedStore.stats().entries}, users=${userCache.stats().users}`,
    ];
    await sendBotHtml(config.telegram.groupId, lines.join('\n'), { replyTo: topicId });
  });

  // /seed
  dp.onNewMessage(filters.command('seed'), async (msg) => {
    if (msg.chat.id !== config.telegram.groupId) return;
    const topicId = getTopicId(msg);
    if (!state.currentApi) {
      await sendBotPlain(config.telegram.groupId, '❌ Zalo chưa kết nối.', { replyTo: topicId });
      return;
    }
    const api = state.currentApi;
    await sendBotPlain(config.telegram.groupId, '🔄 Đang đồng bộ lại danh sách bạn bè & nhóm từ Zalo...', { replyTo: topicId });
    try {
      await Promise.all([refreshFriendsCache(api, true), refreshGroupsCache(api, true)]);

      await sendBotHtml(
        config.telegram.groupId,
        `✅ Đã đồng bộ xong: <b>${friendsCache.stats().count}</b> bạn bè, <b>${groupsCache.stats().count}</b> nhóm.`,
        { replyTo: topicId },
      );
    } catch (err) {
      await sendBotPlain(config.telegram.groupId, `❌ Lỗi /seed: ${String(err)}`, { replyTo: topicId });
    }
  });

  // /update
  dp.onNewMessage(filters.command('update'), async (msg) => {
    const isPrivate = msg.chat.type === 'user';
    const isFromGroup = msg.chat.id === config.telegram.groupId;
    if (!isPrivate && !isFromGroup) return;
    if (!await requireTelegramOperator(msg, 'kiểm tra cập nhật')) return;
    const topicId = isFromGroup ? getTopicId(msg) : undefined;
    console.log(`[Telegram] /update requested by user=${msg.sender.id} chat=${msg.chat.id}`);
    const found = await triggerUpdateCheck(topicId, msg.chat.id);
    if (!found) {
      await sendBotHtml(msg.chat.id, '✅ Bridge đã ở phiên bản mới nhất.', { replyTo: topicId });
    }
  });

  // /admin
  dp.onNewMessage(filters.command('admin'), async (msg) => {
    const ctx = await requireMappedTopic(msg, state, { groupOnly: true });
    if (!ctx) return;
    const groupId = ctx.entry.zaloId;
    await sendBotHtml(
      config.telegram.groupId,
      `🛡 <b>Quản trị nhóm:</b> ${escapeHtml(ctx.entry.name)}`,
      {
        replyTo: ctx.topicId,
        replyMarkup: BotKeyboard.inline([
          [BotKeyboard.callback('👥 Quản lý thành viên', `admin:members:${groupId}:0`)],
          [BotKeyboard.callback('📥 Thành viên chờ duyệt', `admin:pending:${groupId}`)],
          [
            BotKeyboard.callback('🔗 Bật link mời', `admin:link_on:${groupId}`),
            BotKeyboard.callback('🚫 Tắt link mời', `admin:link_off:${groupId}`),
          ],
          [BotKeyboard.callback('❌ Đóng menu', 'admin:close')],
        ]),
      },
    );
  });
}
