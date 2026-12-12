import { filters, type CallbackQueryContext, type Dispatcher, type MessageContext } from '@mtcute/dispatcher';
import { BotKeyboard, InputMedia } from '@mtcute/node';
import { ThreadType } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  aliasCache,
  friendsCache,
  groupsCache,
  msgStore,
  sentMsgStore,
  store,
  userCache,
  type TopicEntry,
} from '../store.js';
import { appGetGroupInfo, appGetGroupMembersInfo } from '../zalo/appApi.js';
import { escapeHtml } from '../utils/format.js';
import { cleanTemp, downloadToTemp } from '../utils/media.js';
import { tgQueue } from '../utils/tgQueue.js';
import { withZaloRetry } from '../utils/zaloRetry.js';
import { getBotClient } from './botClient.js';
import { toMtcuteHtml } from './html.js';
import { downloadTelegramMediaToTemp, sendPhotoFile, uploadLocalFile } from './mediaSender.js';
import {
  getTopicId,
  sendBotHtml,
  sendBotNotice,
  buildTopicUrl,
  type TelegramBridgeState,
} from './handlerContext.js';

const INFO_PAGE_SIZE = 5;
const AVATAR_UPLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const CAPTION_TEXT_LIMIT = 1020;

interface InfoView {
  caption: string;
  replyMarkup: ReturnType<typeof BotKeyboard.inline>;
}

interface PendingAvatarSession {
  topicId: number;
  groupId: string;
  infoMsgId: number;
  requestedBy: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface InfoPanelDeps {
  requireMappedTopic: (
    msg: MessageContext,
    state: TelegramBridgeState,
    opts?: { groupOnly?: boolean },
  ) => Promise<{ topicId: number; entry: TopicEntry; api: ZaloAPI } | null>;
  refreshFriendsCache: (api: ZaloAPI, force?: boolean) => Promise<void>;
  refreshGroupsCache: (api: ZaloAPI, force?: boolean) => Promise<void>;
}

const _defaultAvatarCache = new Map<'group' | 'user', Buffer>();
const _pendingAvatarUploads = new Map<number, PendingAvatarSession>(); // topicId → session

/** Generate a Zalo-style blue gradient default avatar PNG buffer (cached in memory). */
export async function getDefaultZaloAvatarBuffer(kind: 'group' | 'user'): Promise<Buffer> {
  const cached = _defaultAvatarCache.get(kind);
  if (cached) return cached;

  const { createCanvas } = await import('@napi-rs/canvas');
  const size = 512;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');

  // Zalo-style vibrant blue background gradient
  const bg = ctx.createLinearGradient(0, 0, size, size);
  bg.addColorStop(0, '#00B8FF');
  bg.addColorStop(0.55, '#008CFF');
  bg.addColorStop(1, '#0062FF');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, size, size);

  // Subtle top highlight
  const glow = ctx.createRadialGradient(256, 170, 20, 256, 256, 280);
  glow.addColorStop(0, 'rgba(255, 255, 255, 0.14)');
  glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);

  // Crisp white circular badge
  const cx = 256;
  const cy = 256;
  const r = 204;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.clip();

  const sil = ctx.createLinearGradient(0, 145, 0, 415);
  sil.addColorStop(0, '#0095FF');
  sil.addColorStop(1, '#0066F5');
  ctx.fillStyle = sil;

  const drawPerson = (px: number, headY: number, headR: number, shoulderW: number, bodyTopY: number) => {
    // Head
    ctx.beginPath();
    ctx.arc(px, headY, headR, 0, Math.PI * 2);
    ctx.fill();

    // Neck + shoulders
    ctx.beginPath();
    ctx.moveTo(px - shoulderW, 470);
    ctx.lineTo(px - shoulderW, bodyTopY + 34);
    ctx.quadraticCurveTo(px - shoulderW, bodyTopY, px - shoulderW * 0.42, bodyTopY - 4);
    ctx.lineTo(px - headR * 0.48, bodyTopY - 8);
    ctx.lineTo(px - headR * 0.48, headY + headR * 0.72);
    ctx.lineTo(px + headR * 0.48, headY + headR * 0.72);
    ctx.lineTo(px + headR * 0.48, bodyTopY - 8);
    ctx.lineTo(px + shoulderW * 0.42, bodyTopY - 4);
    ctx.quadraticCurveTo(px + shoulderW, bodyTopY, px + shoulderW, bodyTopY + 34);
    ctx.lineTo(px + shoulderW, 470);
    ctx.closePath();
    ctx.fill();
  };

  if (kind === 'group') {
    // Left and right flanking silhouettes
    drawPerson(152, 224, 31, 60, 272);
    drawPerson(360, 224, 31, 60, 272);

    // White separator halo around center silhouette for crisp layering
    ctx.save();
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(256, 206, 40, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(256 - 78, 470);
    ctx.lineTo(256 - 78, 298);
    ctx.quadraticCurveTo(256 - 78, 260, 256 - 32, 255);
    ctx.lineTo(256 + 32, 255);
    ctx.quadraticCurveTo(256 + 78, 260, 256 + 78, 298);
    ctx.lineTo(256 + 78, 470);
    ctx.stroke();
    ctx.restore();

    // Center foreground silhouette
    ctx.fillStyle = sil;
    drawPerson(256, 206, 39, 76, 264);
  } else {
    drawPerson(256, 202, 46, 92, 268);
  }

  ctx.restore();

  const buf = canvas.toBuffer('image/png');
  _defaultAvatarCache.set(kind, buf);
  return buf;
}

/** Build the 1-row pagination keyboard following the user's `Trước (x/N)` / `Tiếp theo (y/N)` format. */
export function buildPaginationRow(
  page: number,
  totalPages: number,
  buildCb: (targetPage: number) => string,
): ReturnType<typeof BotKeyboard.callback>[] {
  if (totalPages <= 1) return [];
  const row: ReturnType<typeof BotKeyboard.callback>[] = [];
  if (page > 0) {
    row.push(BotKeyboard.callback(`⬅️ Trước (${page}/${totalPages})`, buildCb(page - 1)));
  }
  if (page + 1 < totalPages) {
    row.push(BotKeyboard.callback(`Tiếp theo (${page + 2}/${totalPages}) ➡️`, buildCb(page + 1)));
  }
  return row;
}

/** Clamp plain-text-equivalent caption length below Telegram's 1024-char photo caption limit. */
export function fitCaptionHtml(htmlText: string, maxLen = CAPTION_TEXT_LIMIT): string {
  const plain = htmlText.replace(/<[^>]+>/g, '');
  if (plain.length <= maxLen) return htmlText;
  const lines = htmlText.split('\n');
  while (lines.length > 1 && lines.join('\n').replace(/<[^>]+>/g, '').length > maxLen - 4) {
    lines.pop();
  }
  const joined = lines.join('\n');
  if (joined.replace(/<[^>]+>/g, '').length <= maxLen) return `${joined}\n…`;
  return `${escapeHtml(plain.slice(0, maxLen - 1))}…`;
}

function formatGender(gender?: number): string | null {
  if (gender === 0) return 'Nam';
  if (gender === 1) return 'Nữ';
  return null;
}

function formatTimestampDate(ts?: number): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function formatLastOnline(ts?: number): string | null {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return null;
  const ms = ts > 1e12 ? ts : ts * 1000;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 2) return 'Vừa mới truy cập';
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ trước`;
  return new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function safeButtonLabel(text: string, suffix = ''): string {
  const maxBase = Math.max(8, 34 - suffix.length);
  const trimmed = text.length > maxBase ? `${text.slice(0, maxBase - 1)}…` : text;
  return `${trimmed}${suffix}`;
}

// ── User (1-1) data & view builders ───────────────────────────────────────────

interface UserInfoDetails {
  uid: string;
  zaloName: string;
  contactName: string;
  phoneNumber: string;
  avatarUrl: string;
  isFriend: boolean;
  hasSentFriendRequest?: boolean;
  hasReceivedFriendRequest?: boolean;
  isBlocked: boolean;
  genderLabel: string | null;
  birthday: string | null;
  bio: string | null;
  lastOnlineLabel: string | null;
}

async function fetchUserDetails(
  api: ZaloAPI,
  uid: string,
  fallbackName: string,
  refreshFriendsCache?: (api: ZaloAPI, force?: boolean) => Promise<void>,
): Promise<UserInfoDetails> {
  if (!friendsCache.isFresh() && refreshFriendsCache) {
    await refreshFriendsCache(api).catch(() => undefined);
  }
  const [userResp, fullAvtResp, onlineResp, reqStatusResp] = await Promise.all([
    api.getUserInfo(uid).catch(() => null),
    api.getFullAvatar(uid).catch(() => null),
    api.lastOnline(uid).catch(() => null),
    typeof api.getFriendRequestStatus === 'function'
      ? api.getFriendRequestStatus(uid).catch(() => null)
      : Promise.resolve(null),
  ]);

  const uidKey = uid.includes('_') ? uid : `${uid}_0`;
  const profile = (
    userResp?.changed_profiles?.[uidKey]
    ?? userResp?.changed_profiles?.[uid]
    ?? (userResp?.unchanged_profiles?.[uidKey] as Record<string, unknown> | undefined)
    ?? (userResp?.unchanged_profiles?.[uid] as Record<string, unknown> | undefined)
  ) as {
    zaloName?: string;
    displayName?: string;
    avatar?: string;
    phoneNumber?: string;
    isFr?: number;
    isBlocked?: number;
    gender?: number;
    sdob?: string;
    status?: string;
  } | undefined;

  const friend = friendsCache.get(uid);
  const alias = aliasCache.get(uid);
  const zaloName = profile?.zaloName?.trim() || friend?.displayName || fallbackName || uid;
  const contactName = alias || profile?.displayName?.trim() || friend?.displayName || zaloName;
  if (contactName && contactName !== uid) userCache.save(uid, contactName);

  const isFriend = profile?.isFr !== undefined
    ? profile.isFr === 1
    : (reqStatusResp?.is_friend === 1 || Boolean(friend));
  const hasSentFriendRequest = !isFriend && reqStatusResp?.is_requested === 1;
  const hasReceivedFriendRequest = !isFriend && reqStatusResp?.is_requesting === 1;
  const avatarUrl = fullAvtResp?.full_avatar?.trim() || profile?.avatar?.trim() || '';
  const phoneNumber = profile?.phoneNumber?.trim() || '';
  const lastOnlineLabel = onlineResp?.settings?.show_online_status
    ? formatLastOnline(onlineResp.lastOnline)
    : null;

  return {
    uid,
    zaloName,
    contactName,
    phoneNumber,
    avatarUrl,
    isFriend,
    hasSentFriendRequest,
    hasReceivedFriendRequest,
    isBlocked: profile?.isBlocked === 1,
    genderLabel: formatGender(profile?.gender),
    birthday: profile?.sdob?.trim() || null,
    bio: profile?.status?.trim() || null,
    lastOnlineLabel,
  };
}

function buildUserBaseCaption(d: UserInfoDetails): string {
  const connectionLabel = d.isFriend
    ? '✅ Bạn bè'
    : d.hasReceivedFriendRequest
      ? '📩 Đang chờ được đồng ý kết bạn'
      : d.hasSentFriendRequest
        ? '⏳ Đã gửi lời mời kết bạn'
        : '👋 Người lạ';
  const lines = [
    `👤 <b>${escapeHtml(d.contactName)}</b>`,
    `• Tên Zalo: <b>${escapeHtml(d.zaloName)}</b>`,
    `• Tên danh bạ: <b>${escapeHtml(d.contactName)}</b>`,
    `• Số điện thoại: ${d.phoneNumber ? `<code>${escapeHtml(d.phoneNumber)}</code>` : '<i>Không công khai</i>'}`,
    `• ID: <code>${escapeHtml(d.uid)}</code>`,
    `• Kết nối: ${connectionLabel}${d.isBlocked ? ' (🚫 Đang chặn)' : ''}`,
  ];
  const extras = [d.genderLabel, d.birthday ? `🎂 ${d.birthday}` : null].filter(Boolean);
  if (extras.length > 0) lines.push(`• Hồ sơ: ${escapeHtml(extras.join(' · '))}`);
  if (d.lastOnlineLabel) lines.push(`• Hoạt động: ${escapeHtml(d.lastOnlineLabel)}`);
  if (d.bio) lines.push(`• Bio: <i>${escapeHtml(d.bio.slice(0, 120))}</i>`);
  return lines.join('\n');
}

export function buildUserMainView(topicId: number, d: UserInfoDetails): InfoView {
  const rows: ReturnType<typeof BotKeyboard.callback>[][] = [
    [
      BotKeyboard.callback('📱 QR', `i:qr:${topicId}`),
      BotKeyboard.callback('👥 Thêm vào nhóm', `i:ag:${topicId}:0`),
    ],
  ];

  if (!d.isFriend && d.hasReceivedFriendRequest) {
    rows.push([BotKeyboard.callback('🗑 Xóa trò chuyện', `i:dc:${topicId}`)]);
    rows.push([
      BotKeyboard.callback('✅ Đồng ý kết bạn', `i:afa:${topicId}`),
      BotKeyboard.callback('❌ Từ chối kết bạn', `i:afr:${topicId}`),
    ]);
  } else {
    const friendBtn = d.isFriend
      ? BotKeyboard.callback('❌ Xóa bạn', `i:df:${topicId}`)
      : d.hasSentFriendRequest
        ? BotKeyboard.callback('❌ Hủy kết bạn', `i:uf:${topicId}`)
        : BotKeyboard.callback('➕ Kết bạn', `i:af:${topicId}`);
    rows.push([
      BotKeyboard.callback('🗑 Xóa trò chuyện', `i:dc:${topicId}`),
      friendBtn,
    ]);
  }

  rows.push([BotKeyboard.callback('❌ Hủy', 'i:x')]);
  return {
    caption: fitCaptionHtml(buildUserBaseCaption(d)),
    replyMarkup: BotKeyboard.inline(rows),
  };
}

async function buildUserAddToGroupView(
  api: ZaloAPI,
  topicId: number,
  d: UserInfoDetails,
  page: number,
  refreshGroupsCache: (api: ZaloAPI, force?: boolean) => Promise<void>,
): Promise<InfoView> {
  await refreshGroupsCache(api);
  const allGroups = groupsCache.getAll().sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  const related = await api.getRelatedFriendGroup(d.uid).catch(() => null);
  const joinedSet = new Set<string>(related?.groupRelateds?.[d.uid] ?? []);

  const totalPages = Math.max(1, Math.ceil(allGroups.length / INFO_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = allGroups.slice(safePage * INFO_PAGE_SIZE, (safePage + 1) * INFO_PAGE_SIZE);

  // Also check current page group memberIds via getGroupInfo if relatedFriendGroup returned empty (e.g. stranger)
  if (joinedSet.size === 0 && slice.length > 0) {
    const gInfo = await api.getGroupInfo(slice.map((g) => g.groupId)).catch(() => null);
    for (const g of slice) {
      const info = gInfo?.gridInfoMap?.[g.groupId];
      const memIds: string[] = Array.isArray(info?.memVerList) && info.memVerList.length > 0
        ? info.memVerList.map((m: string) => String(m).split('_')[0])
        : Array.isArray(info?.memberIds) ? info.memberIds.map(String) : [];
      if (memIds.includes(d.uid)) joinedSet.add(g.groupId);
    }
  }

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = slice.map((g) => {
    const joined = joinedSet.has(g.groupId);
    const label = safeButtonLabel(g.name, joined ? ' ✅' : '');
    return [BotKeyboard.callback(label, `i:A:${topicId}:${safePage}:${g.groupId}`)];
  });

  if (allGroups.length === 0) {
    rows.push([BotKeyboard.callback('📭 Không có nhóm nào', `i:m:${topicId}`)]);
  }

  const navRow = buildPaginationRow(safePage, totalPages, (p) => `i:ag:${topicId}:${p}`);
  if (navRow.length > 0) rows.push(navRow);
  rows.push([BotKeyboard.callback('⬅️ Quay lại', `i:m:${topicId}`)]);

  const header = `Thêm <b>${escapeHtml(d.contactName)}</b> vào nhóm (✅ - đã tham gia nhóm):`;
  const caption = fitCaptionHtml(`${buildUserBaseCaption(d)}\n\n${header}`);
  return { caption, replyMarkup: BotKeyboard.inline(rows) };
}

// ── Group data & view builders ────────────────────────────────────────────────

interface GroupDetails {
  groupId: string;
  name: string;
  avatarUrl: string;
  memberIds: string[];
  totalMember: number;
  maxMember: number;
  creatorId: string;
  adminIds: Set<string>;
  ownUid: string;
  isAdminOrCreator: boolean;
  desc: string;
  typeLabel: string;
  createdDate: string | null;
  settingTags: string[];
  linkEnabled: boolean;
  inviteLink: string;
  pendingCount: number;
}

async function fetchGroupDetails(api: ZaloAPI, groupId: string, fallbackName: string): Promise<GroupDetails | null> {
  const [appData, webInfo, linkDetail, pendingRes] = await Promise.all([
    appGetGroupInfo(groupId).catch(() => null),
    api.getGroupInfo(groupId).catch(() => null),
    api.getGroupLinkDetail(groupId).catch(() => null),
    api.getPendingGroupMembers(groupId).catch(() => null),
  ]);

  const webData = webInfo?.gridInfoMap?.[groupId] ?? null;
  if (!appData && !webData) return null;

  const rawMemList = appData?.memVerList ?? webData?.memVerList ?? [];
  const memberIds: string[] = Array.isArray(rawMemList) && rawMemList.length > 0
    ? rawMemList.map((m: string) => String(m).split('_')[0])
    : Array.isArray(webData?.memberIds)
      ? webData.memberIds.map(String)
      : [];

  const creatorId = webData?.creatorId ? String(webData.creatorId) : '';
  const adminIds = new Set<string>(Array.isArray(webData?.adminIds) ? webData.adminIds.map(String) : []);
  const ownUid = String(api.getOwnId?.() ?? '');
  const isAdminOrCreator = Boolean(ownUid && (ownUid === creatorId || adminIds.has(ownUid)));

  const settingTags: string[] = [];
  if (webData?.setting) {
    if (webData.setting.joinAppr) settingTags.push('Duyệt TV');
    if (webData.setting.lockSendMsg) settingTags.push('Khoá chat');
    if (webData.setting.lockViewMember) settingTags.push('Ẩn DS TV');
    if (webData.setting.enableMsgHistory) settingTags.push('Xem tin cũ');
  }

  const pendingCount = Array.isArray(pendingRes?.users)
    ? pendingRes.users.length
    : (Array.isArray(webData?.pendingApprove?.uids) ? webData.pendingApprove.uids.length : 0);

  return {
    groupId,
    name: appData?.name || webData?.name || fallbackName || groupId,
    avatarUrl: webData?.fullAvt || webData?.avt || appData?.avt || '',
    memberIds,
    totalMember: appData?.totalMember ?? webData?.totalMember ?? memberIds.length,
    maxMember: webData?.maxMember ?? 0,
    creatorId,
    adminIds,
    ownUid,
    isAdminOrCreator,
    desc: webData?.desc?.trim() || '',
    typeLabel: webData?.type === 2 ? 'Cộng đồng' : 'Nhóm',
    createdDate: formatTimestampDate(webData?.createdTime),
    settingTags,
    linkEnabled: linkDetail?.enabled === 1,
    inviteLink: linkDetail?.enabled === 1 && linkDetail?.link ? linkDetail.link : '',
    pendingCount,
  };
}

function buildGroupBaseCaption(g: GroupDetails, compact = false): string {
  const creatorName = g.creatorId ? (userCache.getNameInGroup(g.creatorId, g.groupId) || userCache.getName(g.creatorId) || g.creatorId) : '';
  const lines = [
    `👥 <b>${escapeHtml(g.name)}</b>`,
    `• ID: <code>${escapeHtml(g.groupId)}</code>`,
    `• Thành viên: <b>${g.totalMember}${g.maxMember ? `/${g.maxMember}` : ''}</b> (${g.typeLabel})`,
  ];
  if (g.inviteLink) {
    lines.push(`• Link mời: ${escapeHtml(g.inviteLink)}`);
  }
  if (creatorName) {
    lines.push(`• Trưởng nhóm: 👑 <b>${escapeHtml(creatorName)}</b>`);
  }
  if (!compact) {
    if (g.adminIds.size > 0) {
      const adminNames = [...g.adminIds].map((id) =>
        escapeHtml(userCache.getNameInGroup(id, g.groupId) || userCache.getName(id) || id),
      );
      lines.push(`• Phó nhóm: ⭐ ${adminNames.join(', ')}`);
    }
    if (g.createdDate) lines.push(`• Ngày tạo: ${escapeHtml(g.createdDate)}`);
    if (g.settingTags.length > 0) lines.push(`• Cài đặt: ${escapeHtml(g.settingTags.join(' · '))}`);
    if (g.desc) lines.push(`• Mô tả: <i>${escapeHtml(g.desc.slice(0, 180))}</i>`);
  }
  return lines.join('\n');
}

export function buildGroupMainView(topicId: number, g: GroupDetails): InfoView {
  const rows: ReturnType<typeof BotKeyboard.callback>[][] = [
    [BotKeyboard.callback(`👥 Thành viên (${g.totalMember})`, `i:gm:${topicId}:0`)],
  ];
  if (g.isAdminOrCreator) {
    const linkBtn = g.linkEnabled
      ? BotKeyboard.callback('🚫 Tắt link mời', `i:gl:${topicId}`)
      : BotKeyboard.callback('🔗 Bật link mời', `i:gl:${topicId}`);
    rows.push([linkBtn, BotKeyboard.callback('🖼 Đổi ảnh đại diện', `i:av:${topicId}`)]);
    rows.push([
      BotKeyboard.callback(`📥 Chờ duyệt (${g.pendingCount})`, `i:gp:${topicId}:0`),
      BotKeyboard.callback('🚫 DS chặn', `i:gb:${topicId}:0`),
    ]);
  } else {
    rows.push([BotKeyboard.callback('🖼 Đổi ảnh đại diện', `i:av:${topicId}`)]);
  }
  rows.push([BotKeyboard.callback('❌ Hủy', 'i:x')]);

  return {
    caption: fitCaptionHtml(buildGroupBaseCaption(g, false)),
    replyMarkup: BotKeyboard.inline(rows),
  };
}

async function resolveMemberNames(
  api: ZaloAPI,
  groupId: string,
  uids: string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const missing: string[] = [];

  const appNames = await appGetGroupMembersInfo(uids).catch(() => null);
  for (const uid of uids) {
    const cached = appNames?.get(uid) || userCache.getNameInGroup(uid, groupId) || userCache.getName(uid);
    if (cached && cached !== uid) {
      result.set(uid, cached);
      userCache.saveForGroup(uid, cached, groupId);
    } else {
      missing.push(uid);
    }
  }

  if (missing.length > 0) {
    const resp = await api.getGroupMembersInfo(missing).catch(() => null);
    const profiles = resp?.profiles ?? {};
    for (const uid of missing) {
      const p = profiles[uid] ?? profiles[`${uid}_0`];
      const name = p?.displayName?.trim() || p?.zaloName?.trim() || uid;
      result.set(uid, name);
      if (name !== uid) userCache.saveForGroup(uid, name, groupId);
    }
  }
  return result;
}

async function buildGroupMembersView(
  api: ZaloAPI,
  topicId: number,
  g: GroupDetails,
  page: number,
): Promise<InfoView> {
  const orderedIds = [...g.memberIds].sort((a, b) => {
    const score = (id: string) => (id === g.creatorId ? 0 : g.adminIds.has(id) ? 1 : 2);
    return score(a) - score(b);
  });

  const totalPages = Math.max(1, Math.ceil(orderedIds.length / INFO_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = orderedIds.slice(safePage * INFO_PAGE_SIZE, (safePage + 1) * INFO_PAGE_SIZE);
  const names = await resolveMemberNames(api, g.groupId, slice);

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = slice.map((uid) => {
    const name = names.get(uid) || uid;
    const prefix = uid === g.creatorId ? '👑 ' : g.adminIds.has(uid) ? '⭐ ' : '';
    return [BotKeyboard.callback(safeButtonLabel(`${prefix}${name}`), `i:B:${topicId}:${safePage}:${uid}`)];
  });

  if (orderedIds.length === 0) {
    rows.push([BotKeyboard.callback('📭 Không lấy được danh sách thành viên', `i:m:${topicId}`)]);
  }

  const navRow = buildPaginationRow(safePage, totalPages, (p) => `i:gm:${topicId}:${p}`);
  if (navRow.length > 0) rows.push(navRow);
  rows.push([BotKeyboard.callback('⬅️ Quay lại', `i:m:${topicId}`)]);

  const caption = fitCaptionHtml(
    `${buildGroupBaseCaption(g, true)}\n\n<b>Danh sách thành viên (${g.totalMember}):</b>`,
  );
  return { caption, replyMarkup: BotKeyboard.inline(rows) };
}

async function buildGroupMemberDetailView(
  api: ZaloAPI,
  topicId: number,
  g: GroupDetails,
  uid: string,
  page: number,
): Promise<InfoView> {
  const details = await fetchUserDetails(api, uid, userCache.getNameInGroup(uid, g.groupId) || uid);
  const roleLabel = uid === g.creatorId
    ? '👑 Trưởng nhóm'
    : g.adminIds.has(uid)
      ? '⭐ Phó nhóm'
      : '👤 Thành viên';

  const lines = [
    `👤 <b>Thành viên ${escapeHtml(details.contactName)}:</b>`,
    `• Vai trò: ${roleLabel}`,
    `• Số điện thoại: ${details.phoneNumber ? `<code>${escapeHtml(details.phoneNumber)}</code>` : '<i>Không công khai</i>'}`,
    `• ID: <code>${escapeHtml(uid)}</code>`,
  ];

  const existingTopic = store.getTopicByZalo(uid, ThreadType.User);
  const dmButton = existingTopic !== undefined
    ? BotKeyboard.url('💬 Nhắn tin riêng ↗', buildTopicUrl(existingTopic))
    : BotKeyboard.callback('💬 Nhắn tin riêng', `sc:${uid}`);

  const rows: ReturnType<typeof BotKeyboard.callback | typeof BotKeyboard.url>[][] = [[dmButton]];

  if (g.isAdminOrCreator && uid !== g.ownUid && uid !== g.creatorId) {
    const deputyBtn = g.adminIds.has(uid)
      ? BotKeyboard.callback('⬇️ Gỡ phó nhóm', `i:D:${topicId}:${page}:${uid}`)
      : BotKeyboard.callback('⭐ Bổ nhiệm phó nhóm', `i:P:${topicId}:${page}:${uid}`);
    rows.push([deputyBtn]);
    rows.push([
      BotKeyboard.callback('👢 Xóa khỏi nhóm', `i:K:${topicId}:${page}:${uid}`),
      BotKeyboard.callback('🚫 Chặn khỏi nhóm', `i:X:${topicId}:${page}:${uid}`),
    ]);
  }

  rows.push([BotKeyboard.callback('⬅️ Quay lại', `i:gm:${topicId}:${page}`)]);

  return {
    caption: fitCaptionHtml(lines.join('\n')),
    replyMarkup: BotKeyboard.inline(rows),
  };
}

async function buildGroupPendingView(
  api: ZaloAPI,
  topicId: number,
  g: GroupDetails,
  page: number,
): Promise<InfoView> {
  const res = await api.getPendingGroupMembers(g.groupId).catch(() => null);
  const users = res?.users ?? [];
  const totalPages = Math.max(1, Math.ceil(users.length / INFO_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = users.slice(safePage * INFO_PAGE_SIZE, (safePage + 1) * INFO_PAGE_SIZE);

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = slice.map((u) => {
    const name = u.dpn || u.uid;
    return [
      BotKeyboard.callback(safeButtonLabel(`✅ ${name}`), `i:pa:${topicId}:${safePage}:${u.uid}`),
      BotKeyboard.callback('❌ Từ chối', `i:pr:${topicId}:${safePage}:${u.uid}`),
    ];
  });
  if (users.length === 0) {
    rows.push([BotKeyboard.callback('📭 Không có thành viên chờ duyệt', `i:m:${topicId}`)]);
  }
  const navRow = buildPaginationRow(safePage, totalPages, (p) => `i:gp:${topicId}:${p}`);
  if (navRow.length > 0) rows.push(navRow);
  rows.push([BotKeyboard.callback('⬅️ Quay lại', `i:m:${topicId}`)]);

  const caption = fitCaptionHtml(
    `${buildGroupBaseCaption(g, true)}\n\n📥 <b>Thành viên chờ duyệt (${users.length}):</b>`,
  );
  return { caption, replyMarkup: BotKeyboard.inline(rows) };
}

async function buildGroupBlockedView(
  api: ZaloAPI,
  topicId: number,
  g: GroupDetails,
  page: number,
): Promise<InfoView> {
  const res = await api.getGroupBlockedMember({ page: 1, count: 50 }, g.groupId).catch(() => null);
  const blocked = res?.blocked_members ?? [];
  const totalPages = Math.max(1, Math.ceil(blocked.length / INFO_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = blocked.slice(safePage * INFO_PAGE_SIZE, (safePage + 1) * INFO_PAGE_SIZE);

  const rows: ReturnType<typeof BotKeyboard.callback>[][] = slice.map((m) => {
    const name = m.dName || m.zaloName || m.id;
    return [BotKeyboard.callback(safeButtonLabel(`🔓 Bỏ chặn: ${name}`), `i:ub:${topicId}:${safePage}:${m.id}`)];
  });
  if (blocked.length === 0) {
    rows.push([BotKeyboard.callback('📭 Không có thành viên bị chặn', `i:m:${topicId}`)]);
  }
  const navRow = buildPaginationRow(safePage, totalPages, (p) => `i:gb:${topicId}:${p}`);
  if (navRow.length > 0) rows.push(navRow);
  rows.push([BotKeyboard.callback('⬅️ Quay lại', `i:m:${topicId}`)]);

  const caption = fitCaptionHtml(
    `${buildGroupBaseCaption(g, true)}\n\n🚫 <b>Danh sách bị chặn (${blocked.length}):</b>`,
  );
  return { caption, replyMarkup: BotKeyboard.inline(rows) };
}

// ── Avatar loading & message editing helpers ──────────────────────────────────

async function fetchAvatarSource(
  avatarUrl: string,
  kind: 'group' | 'user',
): Promise<{ source: string | Buffer; tempPath?: string }> {
  if (avatarUrl) {
    try {
      const localPath = await downloadToTemp(avatarUrl, `zalo_avt_${kind}_${Date.now()}.jpg`);
      return { source: localPath, tempPath: localPath };
    } catch {
      // Fallback below to Zalo-style default avatar
    }
  }
  return { source: await getDefaultZaloAvatarBuffer(kind) };
}

async function editInfoMessage(
  chatId: number,
  messageId: number,
  view: InfoView,
): Promise<void> {
  const bot = getBotClient();
  await tgQueue(() =>
    bot.editMessage({
      chatId,
      message: messageId,
      text: toMtcuteHtml(view.caption),
      replyMarkup: view.replyMarkup,
    }),
  );
}

function clearPendingAvatarSession(topicId: number): PendingAvatarSession | undefined {
  const existing = _pendingAvatarUploads.get(topicId);
  if (existing) {
    clearTimeout(existing.timer);
    _pendingAvatarUploads.delete(topicId);
  }
  return existing;
}

async function restoreGroupMainView(
  api: ZaloAPI | null,
  topicId: number,
  groupId: string,
  infoMsgId: number,
  fallbackName: string,
): Promise<void> {
  if (!api) return;
  const g = await fetchGroupDetails(api, groupId, fallbackName);
  if (!g) return;
  const view = buildGroupMainView(topicId, g);
  await editInfoMessage(config.telegram.groupId, infoMsgId, view).catch(() => undefined);
}

// ── Public interception for 2-minute group avatar upload ──────────────────────

/**
 * Intercept an uploaded image in a topic when the user clicked `🖼 Đổi ảnh đại diện`
 * from `/info` within the 2-minute window. Returns `true` if handled.
 */
export async function consumeInfoAvatarUpload(
  msg: MessageContext,
  state: TelegramBridgeState,
): Promise<boolean> {
  if (msg.chat.id !== config.telegram.groupId) return false;
  const topicId = getTopicId(msg);
  if (!topicId) return false;

  const session = _pendingAvatarUploads.get(topicId);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    clearPendingAvatarSession(topicId);
    return false;
  }
  if (msg.sender.id !== session.requestedBy) return false;

  const media = msg.media;
  const isImagePhoto = media?.type === 'photo';
  const isImageDoc = media?.type === 'document' && Boolean(media.mimeType?.startsWith('image/'));
  if (!isImagePhoto && !isImageDoc) return false;

  const api = state.currentApi;
  if (!api) return false;

  clearPendingAvatarSession(topicId);
  const entry = store.getEntryByTopic(topicId);
  const bot = getBotClient();
  let localPath: string | undefined;

  try {
    const fileName = isImageDoc && media.fileName ? media.fileName : `group_avatar_${Date.now()}.jpg`;
    localPath = await downloadTelegramMediaToTemp(bot, media, fileName);
    await withZaloRetry(
      () => api.changeGroupAvatar(localPath!, session.groupId),
      'changeGroupAvatar',
    );

    const g = await fetchGroupDetails(api, session.groupId, entry?.name || session.groupId);
    const mainView = g ? buildGroupMainView(topicId, g) : null;
    const uploaded = await uploadLocalFile(bot, localPath, 'group-avatar.jpg');

    await tgQueue(() =>
      bot.editMessage({
        chatId: config.telegram.groupId,
        message: session.infoMsgId,
        media: InputMedia.photo(uploaded, {
          caption: mainView ? toMtcuteHtml(mainView.caption) : undefined,
        }),
        ...(mainView ? { replyMarkup: mainView.replyMarkup } : {}),
      }),
    );
    await sendBotNotice(config.telegram.groupId, '✅ Đã cập nhật ảnh đại diện nhóm trên Zalo.', { replyTo: msg.id }).catch(() => undefined);
  } catch (err) {
    console.error('[InfoPanel] Failed to change group avatar:', err);
    await sendBotNotice(config.telegram.groupId, `❌ Không thể đổi ảnh đại diện nhóm: ${String(err)}.`, { replyTo: topicId }).catch(() => undefined);
    await restoreGroupMainView(api, topicId, session.groupId, session.infoMsgId, entry?.name || session.groupId);
  } finally {
    if (localPath) await cleanTemp(localPath).catch(() => undefined);
  }
  return true;
}

// ── Command & Callback registration ───────────────────────────────────────────

/** Register `/info` command for both 1-1 DM topics and Group topics. */
export function registerInfoCommand(
  dp: Dispatcher,
  state: TelegramBridgeState,
  deps: InfoPanelDeps,
): void {
  dp.onNewMessage(filters.command('info'), async (msg) => {
    const ctx = await deps.requireMappedTopic(msg, state);
    if (!ctx) return;

    const { topicId, entry, api } = ctx;
    clearPendingAvatarSession(topicId);

    const bot = getBotClient();
    if (entry.type === ThreadType.User) {
      const d = await fetchUserDetails(api, entry.zaloId, entry.name, deps.refreshFriendsCache);
      const view = buildUserMainView(topicId, d);
      const { source, tempPath } = await fetchAvatarSource(d.avatarUrl, 'user');
      try {
        await sendPhotoFile(bot, config.telegram.groupId, source, {
          threadId: topicId,
          caption: view.caption,
          replyMarkup: view.replyMarkup,
        });
      } finally {
        if (tempPath) await cleanTemp(tempPath).catch(() => undefined);
      }
      return;
    }

    const g = await fetchGroupDetails(api, entry.zaloId, entry.name);
    if (!g) {
      await sendBotNotice(config.telegram.groupId, '❌ Không lấy được thông tin nhóm từ Zalo.', { replyTo: topicId });
      return;
    }

    const view = buildGroupMainView(topicId, g);
    const { source, tempPath } = await fetchAvatarSource(g.avatarUrl, 'group');
    try {
      await sendPhotoFile(bot, config.telegram.groupId, source, {
        threadId: topicId,
        caption: view.caption,
        replyMarkup: view.replyMarkup,
      });
    } finally {
      if (tempPath) await cleanTemp(tempPath).catch(() => undefined);
    }
  });
}

/** Register `i:...` callback query handlers for `/info` menus. */
export function registerInfoCallbacks(
  dp: Dispatcher,
  state: TelegramBridgeState,
  deps: Pick<InfoPanelDeps, 'refreshFriendsCache' | 'refreshGroupsCache'>,
): void {
  dp.onCallbackQuery(filters.startsWith('i:'), async (upd) => {
    const parts = (upd.dataStr ?? '').split(':');
    const action = parts[1];

    if (action === 'x') {
      const cbMsg = await upd.getMessage().catch(() => null);
      const cbTopicId = cbMsg?.isTopicMessage ? (cbMsg.replyToMessage?.threadId ?? undefined) : undefined;
      if (cbTopicId !== undefined) clearPendingAvatarSession(cbTopicId);
      await upd.answer({});
      await upd.client.deleteMessagesById(upd.chat.id, [upd.messageId]).catch(() => undefined);
      return;
    }

    const api = state.currentApi;
    if (!api) {
      await upd.answer({ text: '❌ Zalo chưa kết nối.' }).catch(() => undefined);
      return;
    }

    const topicId = Number(parts[2]);
    if (!Number.isSafeInteger(topicId) || topicId <= 0) {
      await upd.answer({ text: '❌ Dữ liệu nút không hợp lệ.' }).catch(() => undefined);
      return;
    }

    const entry = store.getEntryByTopic(topicId);
    if (!entry) {
      await upd.answer({ text: '❌ Topic chưa được map.' }).catch(() => undefined);
      return;
    }

    const editSelf = (view: InfoView) => editInfoMessage(upd.chat.id, upd.messageId, view);

    try {
      // Cancel active avatar upload session if user navigates away
      if (action !== 'av') clearPendingAvatarSession(topicId);

      // ── Back to Main menu (User or Group) ──────────────────────────────────
      if (action === 'm' || action === 'avc') {
        await upd.answer({});
        if (entry.type === ThreadType.User) {
          const d = await fetchUserDetails(api, entry.zaloId, entry.name, deps.refreshFriendsCache);
          await editSelf(buildUserMainView(topicId, d));
        } else {
          const g = await fetchGroupDetails(api, entry.zaloId, entry.name);
          if (g) await editSelf(buildGroupMainView(topicId, g));
        }
        return;
      }

      // ── User (1-1) actions ─────────────────────────────────────────────────
      if (entry.type === ThreadType.User) {
        const d = await fetchUserDetails(api, entry.zaloId, entry.name, deps.refreshFriendsCache);

        if (action === 'qr') {
          const qrResp = await withZaloRetry(() => api.getQR(d.uid), 'getQR');
          const qrUrl = qrResp?.[d.uid];
          if (!qrUrl) {
            await upd.answer({ text: '❌ Không lấy được mã QR của người dùng này.', alert: true });
            return;
          }
          await upd.answer({});
          const localPath = await downloadToTemp(qrUrl, `zalo_qr_${d.uid}_${Date.now()}.jpg`);
          try {
            await sendPhotoFile(getBotClient(), config.telegram.groupId, localPath, {
              threadId: topicId,
              caption: `<i>📱 QR danh thiếp của <b>${escapeHtml(d.contactName)}</b>.</i>`,
            });
          } finally {
            await cleanTemp(localPath).catch(() => undefined);
          }
          return;
        }

        if (action === 'ag') {
          const page = Number(parts[3] ?? '0') || 0;
          await upd.answer({});
          await editSelf(await buildUserAddToGroupView(api, topicId, d, page, deps.refreshGroupsCache));
          return;
        }

        if (action === 'A') {
          const page = Number(parts[3] ?? '0') || 0;
          const groupId = parts[4];
          if (!groupId) return;

          const related = await api.getRelatedFriendGroup(d.uid).catch(() => null);
          const alreadyIn = new Set(related?.groupRelateds?.[d.uid] ?? []);
          if (alreadyIn.has(groupId)) {
            await upd.answer({ text: 'ℹ️ Người này đã ở trong nhóm.' });
            await editSelf(await buildUserAddToGroupView(api, topicId, d, page, deps.refreshGroupsCache));
            return;
          }

          const addRes = await withZaloRetry(() => api.addUserToGroup(d.uid, groupId), 'addUserToGroup');
          if (addRes?.errorMembers?.includes(d.uid)) {
            await upd.answer({ text: '❌ Không thể thêm vào nhóm này (đã bị chặn hoặc cần duyệt).', alert: true });
            return;
          }
          await upd.answer({ text: '✅ Đã thêm vào nhóm!' });
          await editSelf(await buildUserAddToGroupView(api, topicId, d, page, deps.refreshGroupsCache));
          return;
        }

        if (action === 'dc') {
          await upd.answer({});
          await editSelf({
            caption: fitCaptionHtml(
              `${buildUserBaseCaption(d)}\n\nBạn có chắc chắn muốn xóa trò chuyện với <b>${escapeHtml(d.contactName)}</b>?`,
            ),
            replyMarkup: BotKeyboard.inline([[
              BotKeyboard.callback('✅ Đồng ý xóa', `i:dc1:${topicId}`),
              BotKeyboard.callback('⬅️ Hủy', `i:m:${topicId}`),
            ]]),
          });
          return;
        }

        if (action === 'dc1') {
          const candidates = msgStore.getRecentQuotesByZalo(d.uid, ThreadType.User, 5);
          if (candidates.length === 0) {
            await upd.answer({
              text: '⚠️ Không tìm thấy tin nhắn gần nhất trong bộ nhớ để gọi API xóa trò chuyện trên Zalo.',
              alert: true,
            });
            await editSelf(buildUserMainView(topicId, d));
            return;
          }
          const ownUid = String(api.getOwnId?.() ?? '');
          let deleted = false;
          let lastErr: unknown = null;
          for (const { tgMsgId, quote } of candidates) {
            const rawOwner = quote.uidFrom;
            const ownerId = /^\d+$/.test(rawOwner) && rawOwner !== '0'
              ? rawOwner
              : (sentMsgStore.get(tgMsgId) ? ownUid : d.uid);
            const payload = {
              ownerId,
              cliMsgId: quote.cliMsgId,
              globalMsgId: quote.msgId,
            };
            try {
              await withZaloRetry(
                () => api.deleteChat(payload, d.uid, ThreadType.User),
                'deleteChat',
              );
              deleted = true;
              break;
            } catch (delErr) {
              lastErr = delErr;
              console.warn(`[InfoPanel] deleteChat failed thread=${d.uid} payload=${JSON.stringify(payload)}:`, delErr);
              if (!/Tham số không hợp lệ/i.test(String(delErr))) {
                throw delErr;
              }
            }
          }
          if (!deleted) {
            await upd.answer({
              text: `❌ Zalo từ chối xóa trò chuyện (${String(lastErr)}). Hãy thử nhắn 1 tin mới rồi thử lại.`,
              alert: true,
            });
            await editSelf(buildUserMainView(topicId, d));
            return;
          }
          await upd.answer({ text: '✅ Đã xóa trò chuyện trên Zalo.' });
          await sendBotNotice(
            config.telegram.groupId,
            `🗑 Đã xóa thành công cuộc trò chuyện với ${d.contactName} trên Zalo.`,
            { replyTo: topicId },
          );
          await editSelf(buildUserMainView(topicId, d));
          return;
        }

        if (action === 'df') {
          await upd.answer({});
          await editSelf({
            caption: fitCaptionHtml(
              `${buildUserBaseCaption(d)}\n\nBạn có chắc chắn muốn xóa bạn với <b>${escapeHtml(d.contactName)}</b>?`,
            ),
            replyMarkup: BotKeyboard.inline([[
              BotKeyboard.callback('✅ Đồng ý xóa', `i:df1:${topicId}`),
              BotKeyboard.callback('⬅️ Hủy', `i:m:${topicId}`),
            ]]),
          });
          return;
        }

        if (action === 'df1') {
          await withZaloRetry(() => api.removeFriend(d.uid), 'removeFriend');
          friendsCache.remove(d.uid);
          await upd.answer({ text: '✅ Đã xóa bạn trên Zalo.' });
          await sendBotNotice(
            config.telegram.groupId,
            `🗑 Đã xóa ${d.contactName} khỏi danh bạ trên Zalo.`,
            { replyTo: topicId },
          );
          const refreshed = await fetchUserDetails(api, d.uid, d.contactName);
          await editSelf(buildUserMainView(topicId, {
            ...refreshed,
            isFriend: false,
            hasSentFriendRequest: false,
            hasReceivedFriendRequest: false,
          }));
          return;
        }

        if (action === 'af') {
          await withZaloRetry(
            () => api.sendFriendRequest('Xin chào, mình muốn kết bạn qua Zalo.', d.uid),
            'sendFriendRequest',
          );
          await upd.answer({ text: '✅ Đã gửi lời mời kết bạn!' });
          await editSelf(buildUserMainView(topicId, {
            ...d,
            isFriend: false,
            hasSentFriendRequest: true,
            hasReceivedFriendRequest: false,
          }));
          return;
        }

        if (action === 'uf') {
          await withZaloRetry(
            () => api.undoFriendRequest(d.uid),
            'undoFriendRequest',
          );
          await upd.answer({ text: '🗑 Đã hủy lời mời kết bạn.' });
          await editSelf(buildUserMainView(topicId, {
            ...d,
            isFriend: false,
            hasSentFriendRequest: false,
            hasReceivedFriendRequest: false,
          }));
          return;
        }

        if (action === 'afa') {
          await withZaloRetry(
            () => api.acceptFriendRequest(d.uid),
            'acceptFriendRequest',
          );
          await deps.refreshFriendsCache(api, true).catch(() => undefined);
          await upd.answer({ text: '✅ Đã đồng ý kết bạn!' });
          await editSelf(buildUserMainView(topicId, {
            ...d,
            isFriend: true,
            hasSentFriendRequest: false,
            hasReceivedFriendRequest: false,
          }));
          return;
        }

        if (action === 'afr') {
          await withZaloRetry(
            () => api.rejectFriendRequest(d.uid),
            'rejectFriendRequest',
          );
          await upd.answer({ text: '❌ Đã từ chối lời mời kết bạn.' });
          await editSelf(buildUserMainView(topicId, {
            ...d,
            isFriend: false,
            hasSentFriendRequest: false,
            hasReceivedFriendRequest: false,
          }));
          return;
        }
        return;
      }

      // ── Group actions ──────────────────────────────────────────────────────
      const g = await fetchGroupDetails(api, entry.zaloId, entry.name);
      if (!g) {
        await upd.answer({ text: '❌ Không lấy được thông tin nhóm.', alert: true });
        return;
      }

      if (action === 'gm') {
        const page = Number(parts[3] ?? '0') || 0;
        await upd.answer({});
        await editSelf(await buildGroupMembersView(api, topicId, g, page));
        return;
      }

      if (action === 'B') {
        const page = Number(parts[3] ?? '0') || 0;
        const uid = parts[4];
        if (!uid) return;
        await upd.answer({});
        await editSelf(await buildGroupMemberDetailView(api, topicId, g, uid, page));
        return;
      }

      if (action === 'P' || action === 'D' || action === 'K' || action === 'X') {
        const page = Number(parts[3] ?? '0') || 0;
        const uid = parts[4];
        if (!uid) return;
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        const targetName = userCache.getNameInGroup(uid, g.groupId) || userCache.getName(uid) || uid;
        if (action === 'P') {
          await api.addGroupDeputy(uid, g.groupId);
          await upd.answer({ text: `⭐ Đã bổ nhiệm ${targetName} làm phó nhóm` });
          const updated = await fetchGroupDetails(api, g.groupId, g.name);
          if (updated) await editSelf(await buildGroupMemberDetailView(api, topicId, updated, uid, page));
        } else if (action === 'D') {
          await api.removeGroupDeputy(uid, g.groupId);
          await upd.answer({ text: `⬇️ Đã gỡ quyền phó nhóm của ${targetName}` });
          const updated = await fetchGroupDetails(api, g.groupId, g.name);
          if (updated) await editSelf(await buildGroupMemberDetailView(api, topicId, updated, uid, page));
        } else if (action === 'K') {
          await api.removeUserFromGroup(uid, g.groupId);
          await upd.answer({ text: `👢 Đã xóa ${targetName} khỏi nhóm` });
          const updated = await fetchGroupDetails(api, g.groupId, g.name);
          if (updated) await editSelf(await buildGroupMembersView(api, topicId, updated, page));
        } else if (action === 'X') {
          await api.addGroupBlockedMember(uid, g.groupId);
          await upd.answer({ text: `🚫 Đã chặn ${targetName} khỏi nhóm` });
          const updated = await fetchGroupDetails(api, g.groupId, g.name);
          if (updated) await editSelf(await buildGroupMembersView(api, topicId, updated, page));
        }
        return;
      }

      if (action === 'gl') {
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        if (g.linkEnabled) {
          await api.disableGroupLink(g.groupId);
          await upd.answer({ text: '🚫 Đã tắt link mời nhóm.' });
        } else {
          await api.enableGroupLink(g.groupId);
          await upd.answer({ text: '🔗 Đã bật link mời nhóm.' });
        }
        const updated = await fetchGroupDetails(api, g.groupId, g.name);
        if (updated) await editSelf(buildGroupMainView(topicId, updated));
        return;
      }

      if (action === 'gp') {
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        const page = Number(parts[3] ?? '0') || 0;
        await upd.answer({});
        await editSelf(await buildGroupPendingView(api, topicId, g, page));
        return;
      }

      if (action === 'pa' || action === 'pr') {
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        const page = Number(parts[3] ?? '0') || 0;
        const uid = parts[4];
        if (!uid) return;
        await api.reviewPendingMemberRequest({
          members: [uid],
          isApprove: action === 'pa',
        }, g.groupId);
        await upd.answer({
          text: action === 'pa' ? '✅ Đã duyệt thành viên.' : '❌ Đã từ chối thành viên.',
        });
        const updated = await fetchGroupDetails(api, g.groupId, g.name);
        if (updated) await editSelf(await buildGroupPendingView(api, topicId, updated, page));
        return;
      }

      if (action === 'gb') {
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        const page = Number(parts[3] ?? '0') || 0;
        await upd.answer({});
        await editSelf(await buildGroupBlockedView(api, topicId, g, page));
        return;
      }

      if (action === 'ub') {
        if (!g.isAdminOrCreator) {
          await upd.answer({ text: '⛔ Bạn không phải trưởng/phó nhóm.', alert: true });
          return;
        }
        const page = Number(parts[3] ?? '0') || 0;
        const uid = parts[4];
        if (!uid) return;
        await api.removeGroupBlockedMember(uid, g.groupId);
        await upd.answer({ text: '🔓 Đã bỏ chặn thành viên.' });
        const updated = await fetchGroupDetails(api, g.groupId, g.name);
        if (updated) await editSelf(await buildGroupBlockedView(api, topicId, updated, page));
        return;
      }

      if (action === 'av') {
        clearPendingAvatarSession(topicId);
        const timer = setTimeout(() => {
          const current = _pendingAvatarUploads.get(topicId);
          if (!current || current.infoMsgId !== upd.messageId) return;
          _pendingAvatarUploads.delete(topicId);
          void restoreGroupMainView(state.currentApi, topicId, g.groupId, upd.messageId, g.name);
        }, AVATAR_UPLOAD_TIMEOUT_MS);

        _pendingAvatarUploads.set(topicId, {
          topicId,
          groupId: g.groupId,
          infoMsgId: upd.messageId,
          requestedBy: upd.user.id,
          expiresAt: Date.now() + AVATAR_UPLOAD_TIMEOUT_MS,
          timer,
        });

        await upd.answer({});
        await editSelf({
          caption: fitCaptionHtml(
            `${buildGroupBaseCaption(g, true)}\n\n🖼 <b>Đổi ảnh đại diện nhóm:</b>\nHãy gửi 1 ảnh mới vào topic này trong vòng <b>2 phút</b> (ảnh sẽ không gửi sang Zalo).`,
          ),
          replyMarkup: BotKeyboard.inline([[BotKeyboard.callback('❌ Hủy', `i:avc:${topicId}`)]]),
        });
        return;
      }
    } catch (err) {
      await upd.answer({ text: `❌ Lỗi: ${String(err)}`, alert: true }).catch(() => undefined);
    }
  });
}
