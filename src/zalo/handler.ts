import { AsyncLocalStorage } from 'node:async_hooks';
import { ThreadType, FriendEventType, MuteAction, MuteDuration } from 'zca-js';
import { BotKeyboard, type Message, type TelegramClient } from '@mtcute/node';
import { writeFile } from 'fs/promises';
import path from 'path';
import QRCode from 'qrcode';
import { imageSizeFromFile } from 'image-size/fromFile';

import type { ZaloAPI, ZaloMessage, ZaloMediaContent, ZaloGroupInfoResponse } from './types.js';
import { appGetGroupInfo, appGetGroupMembersInfo } from './appApi.js';
import { extractReactionTargetMsgIds, resolveNativeTelegramReactionPlan } from './reaction.js';
import { extractUndoTargetMsgIds, extractAdminDeleteTargetMsgIds, isUndoMessagePayload } from './undo.js';
import { fetchEcardReminderTitle, parseEcardReminderRef } from './reminder.js';
import { formatZaloCallText, parseZaloCallEvent } from './call.js';
import { formatZaloContactCardHtml, parseZaloContactCard, type ZaloContactCard } from './contact.js';
import {
  classifyGroupMembershipEvent,
  isGroupDispersedOnZalo,
  type GroupMembershipActionType,
} from './groupEvent.js';
import { ZALO_MSG_TYPES } from './types.js';
import { store, type TgSendBase } from '../store.js';
import { getBotClient } from '../telegram/botClient.js';
import { toMtcuteHtml } from '../telegram/html.js';
import {
  sendAnimationFile,
  sendDocumentFile,
  sendHtmlText,
  sendLocationMedia,
  sendPhotoFile,
  sendPhotoGroup,
  sendPollMedia,
  sendUploadedAnimationFile,
  sendUploadedStickerFile,
  sendVideoFile,
  sendVoiceFile,
  uploadLocalFile,
  uploadStickerFile,
  type StickerMediaKind,
  type TgSendOptions,
} from '../telegram/mediaSender.js';
import { config } from '../config.js';
import {
  downloadToTemp,
  downloadToTempFromCandidates,
  cleanTemp,
  convertAnimatedImageToMp4,
  convertAnimatedImageToWebmSticker,
  convertImageToStickerWebp,
  convertSpriteSheetToMp4,
  convertSpriteSheetToWebmSticker,
  getSpriteSheetLayout,
  isAnimatedImageFile,
  sanitizeFileName,
  runWithConcurrency,
  formatBytes,
  getFileSize,
  LARGE_MEDIA_LOG_BYTES,
  type WebmStickerResult,
} from '../utils/media.js';
import { createSharedTempPath } from '../utils/sharedTemp.js';
import { applyZaloMarkupHtml, formatGroupMsgHtml, formatGroupMsg, formatSystemNoticeHtml, groupCaption, isZaloFriendSystemNotice, topicName, truncate, escapeHtml } from '../utils/format.js';
import type { ZaloStyle } from '../utils/format.js';
import { msgStore, setOnMsgMapped, userCache, pollStore, sentMsgStore, zaloAlbumStore, reactionEchoStore, tgReactionEchoStore, reactionSummaryStore, reactionEventDedupeStore, aliasCache, friendsCache, groupsCache, recentlyRecalledMsgIds, recallNotifiedStore, pendingUndoStore, pendingAdminDeleteStore, type ZaloQuoteData } from '../store.js';
import { refreshFriendsAndAliases, upsertGroupFromInfo } from './directorySync.js';
import { tgQueue } from '../utils/tgQueue.js';
import { zaloApiWithRetry } from '../utils/zaloRetry.js';
import {
  createZaloMuteStateCache,
  getMuteUntilFromSnapshot,
  getZaloMuteExpiresAt,
  telegramMuteToZaloSpec,
  type ZaloMuteThreadHint,
} from '../utils/mute.js';
import { maybeAutoReply } from './autoReply.js';
import { initTopicsBackupAndRestore } from './topicsBackup.js';
import {
  getUserClient,
  isUserClientReady,
  sendViaUserClient,
  markTopicUnmutedInCache,
  syncTelegramTopicMute,
  fetchTelegramTopicMuteStates,
  setTelegramTopicMuteChangeHandler,
} from '../telegram/userClient.js';

const botWrap: NonNullable<TgSendOptions['wrapSend']> = (rpc) => tgQueue(rpc);

const _topicSendLocks = new Map<number, Promise<void>>();
const _heldTopicLocks = new AsyncLocalStorage<Set<number>>();

/**
 * Serialize outgoing Telegram send RPCs per topic so multi-message deliveries
 * (such as group sender header + native sticker) land back-to-back without
 * interleaving concurrent messages in the same topic. Re-entrant via ALS.
 */
async function withTopicSendLock<T>(topicId: number | undefined, fn: () => Promise<T>): Promise<T> {
  if (topicId === undefined) return fn();
  const held = _heldTopicLocks.getStore();
  if (held?.has(topicId)) return fn();

  const prev = _topicSendLocks.get(topicId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next, () => next);
  _topicSendLocks.set(topicId, tail);

  await prev.catch(() => undefined);
  try {
    const nextHeld = new Set(held);
    nextHeld.add(topicId);
    return await _heldTopicLocks.run(nextHeld, fn);
  } finally {
    release();
    if (_topicSendLocks.get(topicId) === tail) {
      _topicSendLocks.delete(topicId);
    }
  }
}

/**
 * Send via userClient when `preferUser` is true and User-bot is ready (with
 * automatic fallback to botClient on failure), otherwise send via botClient.
 */
async function sendTg<T>(
  fn: (client: TelegramClient, wrapSend: NonNullable<TgSendOptions['wrapSend']>) => Promise<T>,
  options?: { preferUser?: boolean; threadId?: number },
): Promise<T> {
  const { preferUser = false, threadId } = options ?? {};
  if (preferUser && threadId !== undefined && isUserClientReady()) {
    try {
      return await sendViaUserClient(threadId, (client, userWrap) =>
        fn(client, (rpc) => withTopicSendLock(threadId, () => userWrap(rpc))),
      );
    } catch (userErr) {
      console.error('[Zalo→TG] User-bot send failed, fallback to bot:', userErr);
    }
  }
  return fn(getBotClient(), (rpc) => withTopicSendLock(threadId, () => botWrap(rpc)));
}

function sendBotText(htmlText: string, opts: TgSendOptions = {}): Promise<Message> {
  return sendHtmlText(getBotClient(), config.telegram.groupId, htmlText, {
    ...opts,
    wrapSend: (rpc) => withTopicSendLock(opts.threadId, () => botWrap(rpc)),
  });
}

// ── Bank card HTML parser ────────────────────────────────────────────────────
interface BankCardInfo {
  bankName: string;
  accountNumber: string;
  holderName?: string;
  vietqr: string;
}

function parseBankCardHtml(html: string): BankCardInfo | null {
  const ptags = [...html.matchAll(/<p[^>]*>([^<]+)<\/p>/g)]
    .map(m => m[1].trim()).filter(t => t.length > 0);

  const normalised = html.replace(/&amp;/g, '&');
  const contentMatch = normalised.match(/content=([^&"< ]+)/);
  if (!contentMatch) return null;
  const vietqr = decodeURIComponent(contentMatch[1]);

  // p-tag order from Zalo HTML: [BIN, BankName, AccountNumber, HolderName?, ...]
  const numericTags = ptags.filter(t => /^\d+$/.test(t));
  const textTags    = ptags.filter(t => !/^\d+$/.test(t));

  const accountNumber = numericTags.find(t => t.length !== 6) ?? numericTags[1] ?? numericTags[0] ?? '';
  const bankName      = textTags[0] ?? '';
  const holderName    = textTags[1]?.trim() || undefined;

  if (!vietqr) return null;
  return { bankName, accountNumber, holderName, vietqr };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Fetch group member list and populate `userCache` so mention resolution works
 * immediately even before any group message is received.
 */
/**
 * Re-populate the member cache for a group by re-fetching from the PC App API.
 * Called when app-session becomes available (e.g. after /loginapp).
 */
export async function refreshGroupMemberCache(api: ZaloAPI, groupId: string): Promise<void> {
  if (_memberCacheLoaded.has(groupId)) {
    _memberCacheLoaded.delete(groupId);
  }
  await populateGroupMemberCache(api, groupId);
}

async function populateGroupMemberCache(api: ZaloAPI, groupId: string): Promise<void> {
  try {
    // --- Step 1: try PC App endpoint first (group-wpa.zaloapp.com, separate rate-limit) ---
    let groupData = await appGetGroupInfo(groupId);
    let totalMember = groupData?.totalMember;
    let usedFallback = false;

    if (!groupData) {
      usedFallback = true;
      console.warn(`[Zalo] PC App API unavailable for group ${groupId}, falling back to web API (limited for hidden-member groups). Run /loginapp for full data.`);
      // Fallback: zca-js web API (rate-limited, single call only)
      const info = await api.getGroupInfo(groupId) as {
        gridInfoMap?: Record<string, {
          name?: string;
          memVerList?: string[];
          currentMems?: Array<{ id: string; dName?: string; zaloName?: string }>;
          totalMember?: number;
          hasMoreMember?: number;
        }>;
      };
      groupData = info?.gridInfoMap?.[groupId] ?? null;
      totalMember = groupData?.totalMember;
      if (groupData) upsertGroupFromInfo(groupId, groupData);
    }

    if (!groupData) {
      console.warn(`[Zalo] getGroupInfo: no data for group ${groupId}`);
      return;
    }

    // --- Step 2: names already embedded in currentMems (zero extra API calls) ---
    const knownNames = new Map<string, string>();
    for (const m of (groupData.currentMems ?? [])) {
      const name = m.dName?.trim() || m.zaloName?.trim();
      if (m.id && name) knownNames.set(m.id, name);
    }

    // memVerList entries are "uid_version" — extract all UIDs
    const allUids = (groupData.memVerList ?? [])
      .map(s => s.split('_')[0])
      .filter(Boolean);

    if (allUids.length === 0) {
      console.warn(`[Zalo] group ${groupId}: empty memVerList (totalMember=${groupData.totalMember})`);
      if (totalMember && totalMember > 0) {
        console.warn(`[Zalo] → Group has ${totalMember} members but API returned no member IDs. The group likely has "hide member list" enabled. Run /loginapp to enable full member scanning via PC App API.`);
      }
      return;
    }

    // Detect hidden-member group: web API returns only admins, PC App returns all
    if (usedFallback && totalMember && allUids.length < totalMember) {
      console.warn(`[Zalo] group ${groupId}: web API returned ${allUids.length}/${totalMember} members (likely hidden-member group). Run /loginapp for full list.`);
    }

    // Save immediately for members already covered by currentMems
    let saved = 0;
    for (const uid of allUids) {
      const name = knownNames.get(uid);
      if (name) { userCache.saveForGroup(uid, name, groupId); saved++; }
    }

    // --- Step 3: remaining UIDs — try PC App profile endpoint first, then fall back ---
    const missingUids = allUids.filter(uid => !knownNames.has(uid));
    if (missingUids.length > 0) {
      // Try PC App endpoint (profile-wpa.zaloapp.com) — separate rate-limit bucket
      const appNames = await appGetGroupMembersInfo(missingUids).catch(() => null);
      const stillMissing: string[] = [];

      for (const uid of missingUids) {
        const name = appNames?.get(uid);
        if (name) { userCache.saveForGroup(uid, name, groupId); saved++; }
        else stillMissing.push(uid);
      }

      // Final fallback: zca-js getUserInfo (web API)
      if (stillMissing.length > 0) {
        const BATCH = 50;
        for (let i = 0; i < stillMissing.length; i += BATCH) {
          const batch = stillMissing.slice(i, i + BATCH);
          const resp = await api.getUserInfo(batch) as {
            changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
            unchanged_profiles?: Record<string, unknown>;
          };
          const profiles = resp?.changed_profiles ?? {};
          const unchanged = resp?.unchanged_profiles ?? {};
          for (const uid of batch) {
            const uidKey = uid.includes('_') ? uid : uid + '_0';
            const p = (profiles[uidKey] ?? profiles[uid] ?? unchanged[uidKey] ?? unchanged[uid]) as
              { displayName?: string; zaloName?: string } | undefined;
            const name = p?.displayName?.trim() || p?.zaloName?.trim();
            if (uid && name) { userCache.saveForGroup(uid, name, groupId); saved++; }
          }
        }
      }
    }

    console.log(`[Zalo] Cached ${saved}/${allUids.length} members for group ${groupId}` +
      (missingUids.length ? ` (currentMems: ${knownNames.size}, extra fetch: ${missingUids.length})` : ' (all from currentMems)') +
      (usedFallback && totalMember && allUids.length < totalMember ? ` — partial! Run /loginapp for full ${totalMember} members` : ''));
  } catch (err) {
    console.warn(`[Zalo] populateGroupMemberCache failed for ${groupId}:`, err);
  }
}

// ── Group info cache (avoid repeated getGroupInfo on every message) ───────────
interface GroupInfoEntry { name: string; avt?: string; ts: number }
const _groupInfoCache = new Map<string, GroupInfoEntry>();
const GROUP_INFO_TTL = 5 * 60 * 1000; // 5 min
const TG_CAPTION_LIMIT = 1024; // Telegram photo caption limit

async function getCachedGroupInfo(
  api: ZaloAPI,
  zaloId: string,
): Promise<{ name?: string; avt?: string }> {
  const hit = _groupInfoCache.get(zaloId);
  if (hit && Date.now() - hit.ts < GROUP_INFO_TTL) return hit;
  try {
    const info = await api.getGroupInfo(zaloId) as ZaloGroupInfoResponse;
    const raw = info?.gridInfoMap?.[zaloId];
    if (raw) upsertGroupFromInfo(zaloId, raw);
    const entry: GroupInfoEntry = {
      name: raw?.name ?? '',
      avt:  raw?.avt,
      ts:   Date.now(),
    };
    _groupInfoCache.set(zaloId, entry);
    return entry;
  } catch { return {}; }
}

// ── Muted group cache (avoid repeated getMute on every message) ───────────────
interface ZaloMuteEntry {
  id: string;
  duration: number;
  startTime: number;
  systemTime?: number;
  currentTime?: number;
}

function formatMuteFetchError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; code?: unknown };
    const msg = typeof e.message === 'string' ? e.message : String(err);
    return e.code !== undefined ? `${msg} (code: ${String(e.code)})` : msg;
  }
  return String(err);
}

const _zaloMuteCache = createZaloMuteStateCache({
  onFetchError: (err, { usedCached, isRateLimited }) => {
    const fallbackNote = usedCached ? 'giữ nguyên trạng thái mute cũ' : 'chưa có cache';
    const cooldownNote = isRateLimited ? ', tạm nghỉ 60s' : '';
    console.warn(`[Zalo→TG] Lỗi đọc trạng thái mute Zalo: ${formatMuteFetchError(err)} (${fallbackNote}${cooldownNote})`);
  },
});

async function fetchMutedZaloState(
  api: ZaloAPI,
): Promise<{ groups: Map<string, number>; peers: Map<string, number> }> {
  const muteInfo = await zaloApiWithRetry(api).getMute() as {
    groupChatEntries?: ZaloMuteEntry[];
    chatEntries?: ZaloMuteEntry[];
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const toMap = (entries?: ZaloMuteEntry[]) => {
    const map = new Map<string, number>();
    for (const e of entries ?? []) {
      const expiresAt = getZaloMuteExpiresAt(e, nowSec);
      if (expiresAt > 0) map.set(String(e.id), expiresAt);
    }
    return map;
  };
  return {
    groups: toMap(muteInfo.groupChatEntries),
    peers:  toMap(muteInfo.chatEntries),
  };
}

/**
 * Currently-muted Zalo thread ids → Telegram-compatible muteUntil timestamp,
 * cached with 5s TTL for active threads, 120s for muted threads, and 60s
 * cooldown after Zalo rate-limit (-69).
 */
async function getMutedZaloState(
  api: ZaloAPI,
  threadHint?: ZaloMuteThreadHint,
) {
  return _zaloMuteCache.getState(() => fetchMutedZaloState(api), threadHint);
}

/** Skip-muted-groups behavior (opt-in): drop messages from muted Zalo groups. */
async function isMutedZaloGroup(api: ZaloAPI, groupId: string): Promise<boolean> {
  if (!config.zalo.skipMutedGroups) return false;
  const state = await getMutedZaloState(api, { threadId: groupId, type: 1 });
  return getMuteUntilFromSnapshot(state, groupId, 1) > 0;
}

/**
 * Return Telegram-compatible muteUntil timestamp for a Zalo thread (0 = not muted),
 * respecting timed mutes and ZALO_MUTE_SILENT.
 */
async function getZaloMuteUntilForThread(
  api: ZaloAPI,
  threadId: string,
  type: 0 | 1,
): Promise<number> {
  if (!config.zalo.muteSilentMirror) return 0;
  const state = await getMutedZaloState(api, { threadId, type });
  return getMuteUntilFromSnapshot(state, threadId, type);
}

// In-flight topic creation promises — prevents duplicate topic creation when
// many messages arrive concurrently for the same conversation (e.g. 20-photo album).
const _pendingTopics = new Map<string, Promise<number>>();

async function resolveUserDisplayName(
  api: ZaloAPI,
  uid: string | undefined,
  fallback = 'ai đó',
  groupId?: string,
): Promise<string> {
  const cleanUid = uid?.trim();
  if (!cleanUid) return fallback;

  const friend = friendsCache.get(cleanUid);
  const contactName = friend?.alias?.trim()
    || aliasCache.get(cleanUid)?.trim()
    || friend?.displayName?.trim();
  if (contactName) return contactName;

  if (groupId) {
    const groupName = userCache.getNameInGroup(cleanUid, groupId)?.trim();
    if (groupName) return groupName;
  }

  const cached = userCache.getName(cleanUid);
  if (cached?.trim()) return cached;

  try {
    const resp = await api.getUserInfo(cleanUid) as {
      changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
      unchanged_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
    };
    // API appends "_0" to bare UIDs before sending, so the response key is "uid_0"
    const uidKey = cleanUid.includes('_') ? cleanUid : `${cleanUid}_0`;
    const profile =
      resp?.changed_profiles?.[uidKey] ??
      resp?.changed_profiles?.[cleanUid] ??
      resp?.unchanged_profiles?.[uidKey] ??
      resp?.unchanged_profiles?.[cleanUid];
    const name = profile?.displayName?.trim() || profile?.zaloName?.trim();
    if (name) {
      userCache.save(cleanUid, name);
      return name;
    }
  } catch (err) {
    console.warn(`[Zalo] resolveUserDisplayName failed for ${cleanUid}:`, err);
  }

  // Prefer the caller-supplied fallback (e.g. senderName from message data)
  // over the raw UID — only use UID when no real name is available at all.
  return (fallback && fallback !== 'ai đó') ? fallback : (cleanUid || fallback);
}

async function maybeRenameExistingDmTopic(
  topicId: number,
  zaloId: string,
  displayName: string,
): Promise<void> {
  const entry = store.getEntryByTopic(topicId);
  if (!entry || entry.type !== ThreadType.User || entry.name === displayName) return;

  const nextName = topicName(displayName, ThreadType.User);
  try {
    await tgQueue(() =>
      getBotClient().editForumTopic({
        chatId: config.telegram.groupId,
        topicId,
        title: nextName,
      }),
    );
    store.updateName(topicId, displayName);
    console.log(`[Zalo→TG] Renamed DM topic for ${zaloId}: "${entry.name}" → "${displayName}"`);
  } catch (err) {
    if (isTopicDeletedError(err)) throw err;
    // Telegram rejects renames whose formatted title equals the current one
    // (raw displayName changed, rendered topic name didn't) — still record the
    // new name locally and stay silent instead of spamming a warning (issue #65).
    const msg = err instanceof Error ? err.message : String(err);
    if (/topic_not_modified|topic not modified/i.test(msg)) {
      store.updateName(topicId, displayName);
      return;
    }
    console.warn(`[Zalo→TG] Failed to rename DM topic ${topicId} for ${zaloId}:`, err);
  }
}

async function getOrCreateTopic(
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl?: string,
  forceRecreate = false,
): Promise<number> {
  if (!forceRecreate) {
    const existing = store.getTopicByZalo(zaloId, type);
    if (existing !== undefined) {
      await maybeRenameExistingDmTopic(existing, zaloId, displayName);
      return existing;
    }
  }

  const pendingKey = `${type}:${zaloId}`;
  const inFlight = _pendingTopics.get(pendingKey);
  if (inFlight) return inFlight;

  const promise = _doCreateTopic(zaloId, type, displayName, avatarUrl)
    .finally(() => _pendingTopics.delete(pendingKey));
  _pendingTopics.set(pendingKey, promise);
  return promise;
}

/**
 * Check if a TG API error means the topic/thread was deleted.
 * If so, remove the stale mapping and re-throw so the caller can recreate.
 */
function isTopicDeletedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /message thread not found|thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(msg);
}

/**
 * Returns true if the error is a media-download failure (axios ETIMEDOUT,
 * ECONNRESET, etc.) — i.e. the CDN was unreachable after all retries.
 * Used in the top-level catch to send a user-facing notification instead of
 * silently dropping the message.
 */
function isDownloadError(err: unknown): boolean {
  if (err == null || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  // AxiosError carries .isAxiosError and .code directly
  if (e.isAxiosError === true) return true;
  const code = typeof e.code === 'string' ? e.code : '';
  if (['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNABORTED'].includes(code)) return true;
  // Nested cause (AggregateError wrapping ETIMEDOUT)
  if (e.cause != null && isDownloadError(e.cause)) return true;
  return false;
}

/**
 * Wrapper around a TG send call: if it fails because the topic was deleted,
 * remove stale mapping, recreate the topic, and retry once.
 */
async function sendWithTopicRecovery<T>(
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl: string | undefined,
  sendFn: (topicId: number) => Promise<T>,
  currentTopicId: number,
): Promise<T> {
  try {
    return await sendFn(currentTopicId);
  } catch (err) {
    if (!isTopicDeletedError(err)) throw err;
    console.warn(`[Zalo→TG] Topic ${currentTopicId} deleted — removing mapping and recreating for ${zaloId}`);
    store.remove(currentTopicId);
    const newTopicId = await getOrCreateTopic(zaloId, type, displayName, avatarUrl, true);
    return sendFn(newTopicId);
  }
}

async function _doCreateTopic(
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl?: string,
): Promise<number> {
  // Re-check after acquiring "lock" — another concurrent call may have finished
  const existing = store.getTopicByZalo(zaloId, type);
  if (existing !== undefined) return existing;

  const name  = topicName(displayName, type);
  const color = type === ThreadType.Group ? 0xFF93B2 : 0x6FB9F0;

  let topicId: number;
  try {
    const topic = await tgQueue(() =>
      getBotClient().createForumTopic({
        chatId: config.telegram.groupId,
        title: name,
        icon: color,
      }),
    );
    topicId = topic.replyToMessage?.threadId ?? topic.id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/not enough rights|CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN|TOPIC_|rights to manage/i.test(msg)) {
      console.error(`[Zalo→TG] Cannot create topic — bot lacks "Manage Topics" admin right. Falling back to General topic.`);
      // Use topic ID 1 (General) as fallback so messages still get delivered
      const fallbackId = 1;
      store.set({ topicId: fallbackId, zaloId, type, name: displayName });
      return fallbackId;
    }
    throw err;
  }

  store.set({ topicId, zaloId, type, name: displayName });
  markTopicUnmutedInCache(topicId);
  console.log(`[Zalo→TG] New topic: "${name}" (topicId=${topicId})`);

  // Pin group avatar as the first message in the topic
  if (type === 1 /* Group */ && avatarUrl) {
    let localPath: string | undefined;
    try {
      localPath = await downloadToTemp(avatarUrl, `avatar_${Date.now()}.jpg`);
      const avatarMsg = await sendPhotoFile(getBotClient(), config.telegram.groupId, localPath, {
        threadId: topicId,
        caption: `<i>🖼 Ảnh đại diện nhóm <b>${escapeHtml(displayName)}</b>.</i>`,
        wrapSend: botWrap,
      });
      try {
        await tgQueue(() =>
          getBotClient().pinMessage({
            chatId: config.telegram.groupId,
            message: avatarMsg.id,
            notify: false,
          }),
        );
      } catch { /* pinning requires admin rights */ }
    } catch (avatarErr) {
      console.warn(`[Zalo→TG] Failed to pin group avatar for ${displayName}:`, avatarErr);
    } finally {
      if (localPath) await cleanTemp(localPath);
    }
  }

  return topicId;
}

/**
 * Parse `content` field which is either a JSON string, a plain string, or
 * already an object. Returns a normalised `ZaloMediaContent` object.
 */
function parseContent(raw: string | ZaloMediaContent | Record<string, unknown>): {
  text: string | null;
  media: ZaloMediaContent;
} {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as ZaloMediaContent;
      return { text: null, media: parsed };
    } catch {
      // plain text string
      return { text: raw, media: {} };
    }
  }
  return { text: null, media: raw as ZaloMediaContent };
}

/** Deliver an animation while preserving a Telegram message for every format. */
async function sendAnimationWithFallback(
  localPath: string,
  options: TgSendOptions,
  fileName: string,
  preferUser = false,
): Promise<Message> {
  try {
    return await sendTg(
      (client, wrapSend) => sendAnimationFile(client, config.telegram.groupId, localPath, { ...options, fileName, wrapSend }),
      { preferUser, threadId: options.threadId },
    );
  } catch (animationErr) {
    console.warn('[Zalo→TG] Animation rejected; trying video:', animationErr);
  }

  try {
    return await sendTg(
      (client, wrapSend) => sendVideoFile(client, config.telegram.groupId, localPath, { ...options, fileName, wrapSend }),
      { preferUser, threadId: options.threadId },
    );
  } catch (videoErr) {
    console.warn('[Zalo→TG] Animation video rejected; sending as document:', videoErr);
  }

  return sendTg(
    (client, wrapSend) => sendDocumentFile(client, config.telegram.groupId, localPath, { ...options, fileName, wrapSend }),
    { preferUser, threadId: options.threadId },
  );
}

/** Deliver a Zalo voice note via native voice bubble, falling back to document if rejected or conversion fails. */
async function sendVoiceWithFallback(
  localPath: string,
  options: TgSendOptions,
  fileName: string,
  preferUser = false,
): Promise<Message> {
  try {
    return await sendTg(
      (client, wrapSend) => sendVoiceFile(client, config.telegram.groupId, localPath, { ...options, wrapSend }),
      { preferUser, threadId: options.threadId },
    );
  } catch (voiceErr) {
    console.warn('[ZaloHandler] Voice send failed; falling back to document:', voiceErr);
  }

  return sendTg(
    (client, wrapSend) => sendDocumentFile(client, config.telegram.groupId, localPath, {
      ...options,
      fileName: sanitizeFileName(fileName),
      wrapSend,
    }),
    { preferUser, threadId: options.threadId },
  );
}

// ── Poll helpers ─────────────────────────────────────────────────────────────

import type { PollOptions } from 'zca-js';

function buildScoreText(header: string, options: Pick<PollOptions, 'content' | 'votes'>[], closed: boolean): string {
  const total = options.reduce((s, o) => s + (o.votes ?? 0), 0);
  const lines = options.map(o => {
    const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    return `${escapeHtml(o.content)}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
});

  const status = closed ? ' <i>[Đã đóng]</i>' : '';
  return `📊 <b>${escapeHtml(header)}</b>${status}\n\nTổng: ${total} phiếu\n\n${lines.join('\n\n')}`;
}

// ── Main handler ─────────────────────────────────────────────────────────────

/** Track which groups already had their member cache populated this session. */
const _memberCacheLoaded = new Set<string>();

/** Clear the loaded-set so the next setupZaloHandler re-populates all groups. */
export function resetMemberCacheLoaded(): void {
  _memberCacheLoaded.clear();
}

/**
 * In-flight dedup set — holds msgIds that are currently being processed.
 * Prevents race condition where multiple reaction re-emits arrive concurrently
 * before any of them is saved to msgStore, causing all to pass the msgStore check.
 */
const _inFlightMsgIds = new Set<string>();

/**
 * Ref-counted set of Zalo message IDs currently in-flight (downloading/uploading
 * to Telegram). Used so `chat.delete` defers its "chưa được bridge" fallback
 * until upload completes or fails instead of racing with media uploads.
 */
const IN_FLIGHT_UPLOAD_TTL_MS = 120_000;
const _inFlightUploadRefs = new Map<string, { count: number; timer: ReturnType<typeof setTimeout> }>();

function acquireInFlightUploadIds(ids: readonly string[]): string[] {
  const valid = Array.from(new Set(ids.filter(id => id && id !== '0')));
  for (const id of valid) {
    const existing = _inFlightUploadRefs.get(id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => _inFlightUploadRefs.delete(id), IN_FLIGHT_UPLOAD_TTL_MS);
    timer.unref?.();
    _inFlightUploadRefs.set(id, { count: (existing?.count ?? 0) + 1, timer });
  }
  return valid;
}

function releaseInFlightUploadIds(ids: readonly string[]): string[] {
  const fullyReleased: string[] = [];
  for (const id of ids) {
    const existing = _inFlightUploadRefs.get(id);
    if (!existing) continue;
    existing.count -= 1;
    if (existing.count <= 0) {
      clearTimeout(existing.timer);
      _inFlightUploadRefs.delete(id);
      fullyReleased.push(id);
    }
  }
  return fullyReleased;
}

function isAnyInFlightUpload(ids: readonly string[]): boolean {
  return ids.some(id => _inFlightUploadRefs.has(id));
}

/** The active 'message' handler, captured so /history can replay messages
 *  through the exact same pipeline AND await each one (guaranteeing order,
 *  which `listener.emit` cannot since the handler is async and not awaited). */
let _activeMessageHandler: ((msg: ZaloMessage) => Promise<void>) | null = null;

interface PendingHistoryRequest {
  api: ZaloAPI;
  groupId: string;
  count: number;
  pages: number;
  messages: ZaloMessage[];
  seen: Set<string>;
  timer: ReturnType<typeof setTimeout>;
  resolve: (messages: ZaloMessage[]) => void;
  reject: (err: Error) => void;
}

let _pendingHistoryRequest: PendingHistoryRequest | null = null;

function finishHistoryRequest(req: PendingHistoryRequest, err?: Error): void {
  if (_pendingHistoryRequest !== req) return;
  clearTimeout(req.timer);
  _pendingHistoryRequest = null;
  if (err) { req.reject(err); return; }
  const newest = [...req.messages]
    .sort((a, b) => Number(b?.data?.ts ?? 0) - Number(a?.data?.ts ?? 0))
    .slice(0, req.count)
    .sort((a, b) => Number(a?.data?.ts ?? 0) - Number(b?.data?.ts ?? 0));
  req.resolve(newest);
}

/** Fetch group history through the working listener WebSocket protocol. */
export function requestGroupHistory(
  api: ZaloAPI,
  groupId: string,
  count: number,
): Promise<ZaloMessage[]> {
  if (_pendingHistoryRequest) {
    return Promise.reject(new Error('Đang có một yêu cầu /history khác chạy.'));
  }
  return new Promise<ZaloMessage[]>((resolve, reject) => {
    const req: PendingHistoryRequest = {
      api,
      groupId,
      count,
      pages: 0,
      messages: [],
      seen: new Set(),
      resolve,
      reject,
      timer: setTimeout(() => {
        if (req.messages.length > 0) finishHistoryRequest(req);
        else finishHistoryRequest(req, new Error('Zalo không trả dữ liệu lịch sử trong 20 giây.'));
      }, 20_000),
    };
    _pendingHistoryRequest = req;
    api.listener.requestOldMessages(ThreadType.Group);
  });
}

/**
 * Replay messages through the live message pipeline, one at a time, awaiting
 * each so they render to Telegram in the given order. Returns the count
 * processed. Used by the /history backfill command.
 */
export async function replayHistoryMessages(messages: ZaloMessage[], gapMs = 250): Promise<number> {
  const handler = _activeMessageHandler;
  if (!handler) return 0;
  let processed = 0;
  for (const msg of messages) {
    try {
      await handler(msg);
      processed++;
    } catch (err) {
      console.warn('[replayHistory] handler error:', err);
    }
    if (gapMs > 0) await new Promise(r => setTimeout(r, gapMs));
  }
  return processed;
}

export async function setupZaloHandler(api: ZaloAPI): Promise<void> {
  // Pre-populate userCache for all existing group topics after boot settles (10s delay)
  // and stagger calls by 2 s each to avoid triggering the rate limiter (code 221).
  const startupGroups = store.all().filter(e => e.type === 1 /* Group */ && !e.left);
  if (startupGroups.length > 0) {
    const timer = setTimeout(() => {
      void (async () => {
        for (let i = 0; i < startupGroups.length; i++) {
          const gid = startupGroups[i].zaloId;
          if (_memberCacheLoaded.has(gid)) continue;
          if (i > 0) await new Promise(r => setTimeout(r, 2000));
          _memberCacheLoaded.add(gid);
          await populateGroupMemberCache(api, gid);
        }
      })();
    }, 10_000);
    timer.unref?.();
  }

  // Load address-book names BEFORE attaching listeners so that the first
  // message event already has names available for topic naming.
  try {
    await refreshFriendsAndAliases(api, { includeAliases: true });
    console.log(`[Zalo] Loaded ${aliasCache.size()} contact names (${friendsCache.stats().count} friends)`);
  } catch (err) {
    console.warn('[Zalo] Failed to load address-book names:', err);
  }

  const findMappedTgMsgId = (ids: readonly string[]): number | undefined => {
    for (const id of ids) {
      const tgMsgId = msgStore.getTgMsgId(id) ?? sentMsgStore.getByZaloMsgId(id);
      if (tgMsgId !== undefined) return tgMsgId;
    }
    return undefined;
  };

  const notifyZaloRecall = async (
    tgMsgId: number,
    zaloMsgIds: readonly string[],
    zaloId: string,
    type: 0 | 1,
    topicId: number,
  ): Promise<void> => {
    if (zaloMsgIds.some(id => recentlyRecalledMsgIds.has(id))) {
      console.log(`[ZaloHandler] Undo: skip notification for recently-recalled msgIds=${zaloMsgIds.join(',')}`);
      return;
    }
    if (config.zalo.excludeThreads[`${type}:${zaloId}`]) {
      console.log(`[ZaloHandler] Undo: skip excluded thread ${zaloId}`);
      return;
    }
    // Dedupe across every known ID for this message (live vs catch-up sync).
    if (zaloMsgIds.some(id => recallNotifiedStore.has(id))) {
      console.log(`[ZaloHandler] Undo: already notified for msgIds=${zaloMsgIds.join(',')}, skipping duplicate`);
      return;
    }
    for (const id of zaloMsgIds) recallNotifiedStore.markIfFirst(id);

    try {
      await sendBotText(
        `<i>🗑 Tin nhắn này đã bị thu hồi trên Zalo.</i>`,
        { threadId: topicId, replyTo: tgMsgId },
      );
      console.log(`[ZaloHandler] Undo: notified recall for TG msg ${tgMsgId} (zaloMsgIds=${zaloMsgIds.join(',')})`);
    } catch (sendErr) {
      for (const id of zaloMsgIds) recallNotifiedStore.unmark(id);
      throw sendErr;
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleZaloUndo = async (undo: any): Promise<void> => {
    try {
      const data = undo?.data;
      const candidateIds = extractUndoTargetMsgIds(data);
      if (candidateIds.length === 0) {
        console.log(`[ZaloHandler] Undo: could not resolve msgId, raw undo data:`, JSON.stringify(data));
        return;
      }

      if (candidateIds.some(id => recentlyRecalledMsgIds.has(id))) {
        console.log(`[ZaloHandler] Undo: skip notification for recently-recalled msgIds=${candidateIds.join(',')}`);
        return;
      }

      const zaloId = String(undo?.threadId ?? data?.idTo ?? '');
      const type = (
        typeof undo?.isGroup === 'boolean'
          ? (undo.isGroup ? 1 : 0)
          : (undo?.type === ThreadType.Group ? 1 : 0)
      ) as 0 | 1;

      if (zaloId && config.zalo.excludeThreads[`${type}:${zaloId}`]) {
        console.log(`[ZaloHandler] Undo: skip excluded thread ${zaloId}`);
        return;
      }

      const tgMsgId = findMappedTgMsgId(candidateIds);
      const topicId = zaloId ? store.getTopicByZalo(zaloId, type) : undefined;
      if (tgMsgId === undefined) {
        // Message may still be in-flight (e.g. album debounce / media download / TG upload).
        // Stash the recall briefly so msgStore.save() triggers the notice once mapped.
        pendingUndoStore.stash({
          zaloMsgIds: candidateIds,
          zaloId,
          threadType: type,
          topicId,
        });
        console.log(`[ZaloHandler] Undo: no TG mapping yet for zaloMsgIds=${candidateIds.join(',')}; stashed for deferred delivery`);
        return;
      }

      if (topicId === undefined) return;
      await notifyZaloRecall(tgMsgId, candidateIds, zaloId, type, topicId);
    } catch (err) {
      console.error('[ZaloHandler] Undo error:', err);
    }
  };

  const sendAdminDeleteNotice = async (
    actorName: string,
    topicId: number,
    silent: boolean,
    tgMsgId?: number,
    logDetail?: string,
  ): Promise<void> => {
    const html = tgMsgId !== undefined
      ? `<i>🗑 Tin nhắn này đã bị <b>${escapeHtml(actorName)}</b> (admin) xoá trên Zalo.</i>`
      : `<i>🗑 Admin <b>${escapeHtml(actorName)}</b> đã xoá một tin nhắn (chưa được bridge) trên Zalo.</i>`;
    await sendBotText(html, {
      threadId: topicId,
      silent,
      ...(tgMsgId !== undefined ? { replyTo: tgMsgId } : {}),
    });
    if (tgMsgId !== undefined) {
      console.log(`[ZaloHandler] chat.delete: notified TG msg ${tgMsgId} deleted by ${actorName}${logDetail ? ` (${logDetail})` : ''}`);
    }
  };

  const releaseInFlightAndFlushPendingDeletes = (ids: readonly string[]): void => {
    const released = releaseInFlightUploadIds(ids);
    if (released.length === 0) return;
    let pendingDel = pendingAdminDeleteStore.consume(released);
    while (pendingDel) {
      const topicId = pendingDel.topicId ?? store.getTopicByZalo(pendingDel.zaloId, pendingDel.threadType);
      if (topicId !== undefined) {
        void sendAdminDeleteNotice(pendingDel.actorName, topicId, pendingDel.silent).catch((err) => {
          console.error('[ZaloHandler] Failed fallback chat.delete notice:', err);
        });
      }
      pendingDel = pendingAdminDeleteStore.consume(released);
    }
  };

  const resolvePendingTarget = (
    pending: { zaloId: string; threadType: 0 | 1; topicId?: number },
    quote: ZaloQuoteData,
  ): { zaloId: string; threadType: 0 | 1; topicId: number } | undefined => {
    const zaloId = pending.zaloId || quote.zaloId;
    const threadType = pending.zaloId ? pending.threadType : quote.threadType;
    const topicId = pending.topicId ?? store.getTopicByZalo(zaloId, threadType);
    return topicId !== undefined ? { zaloId, threadType, topicId } : undefined;
  };

  setOnMsgMapped((tgMsgId, mappedIds, quote) => {
    const pendingUndo = pendingUndoStore.consume(mappedIds);
    if (pendingUndo) {
      const target = resolvePendingTarget(pendingUndo, quote);
      if (target) {
        const allIds = Array.from(new Set([...pendingUndo.zaloMsgIds, ...mappedIds]));
        void notifyZaloRecall(tgMsgId, allIds, target.zaloId, target.threadType, target.topicId).catch((err) => {
          console.error('[ZaloHandler] Deferred undo error:', err);
        });
      }
    }

    const pendingDel = pendingAdminDeleteStore.consume(mappedIds);
    if (pendingDel) {
      const target = resolvePendingTarget(pendingDel, quote);
      if (target) {
        void sendAdminDeleteNotice(pendingDel.actorName, target.topicId, pendingDel.silent, tgMsgId, 'deferred').catch((err) => {
          console.error('[ZaloHandler] Deferred chat.delete error:', err);
        });
      }
    }
  });

  const handleZaloMessage = async (msg: ZaloMessage): Promise<void> => {
    let trackedUploadIds: string[] = [];
    try {
      // Catch-up old_messages wraps recalled events as regular messages with content.deleteMsg.
      if (isUndoMessagePayload(msg?.data)) {
        await handleZaloUndo(msg);
        return;
      }

      // Skip TG→Zalo echo (re-emitted by Zalo server) but forward
      // real self messages sent directly from the Zalo app.
      if (msg.isSelf) {
        // Hydrate quote metadata (including real cliMsgId) from self echo so
        // reactions, 🙈 recall, and quoted replies work on TG→Zalo messages.
        const echoIds = [msg.data.msgId, msg.data.realMsgId, msg.data.cliMsgId]
          .map((id) => (id === undefined || id === null ? '' : String(id).trim()))
          .filter((id) => Boolean(id && id !== '0'));
        const { text: _echoText, media: _echoMedia } = parseContent(msg.data.content);
        const _echoContent = _echoText !== null ? _echoText : (_echoMedia as Record<string, unknown>);
        const echoPatch = {
          msgId: msg.data.msgId || msg.data.realMsgId || '',
          cliMsgId: msg.data.cliMsgId ?? '',
          msgType: msg.data.msgType ?? ZALO_MSG_TYPES.TEXT,
          content: _echoContent,
          ts: msg.data.ts,
          ttl: msg.data.ttl ?? 0,
        };

        let _tgId: number | undefined;
        for (const id of echoIds) {
          _tgId = msgStore.getTgMsgId(id) ?? sentMsgStore.getByZaloMsgId(id);
          if (_tgId !== undefined) break;
        }

        if (_tgId !== undefined) {
          if (msgStore.getQuote(_tgId)) {
            msgStore.updateQuoteFromEcho(_tgId, echoPatch);
          } else {
            msgStore.save(_tgId, echoIds, {
              ...echoPatch,
              uidFrom: String(api.getOwnId?.() ?? ''),
              zaloId: msg.threadId,
              threadType: msg.type as 0 | 1,
            });
          }
        }

        // If this msgId is already tracked in sentMsgStore OR we're in the
        // middle of sending to this Zalo thread → it's an echo, skip.
        const isEcho = sentMsgStore.getByZaloMsgId(msg.data.msgId) !== undefined
          || sentMsgStore.isSendingTo(msg.threadId);
        if (isEcho) {
          if (_tgId === undefined) {
            msgStore.stashPendingSelfEcho(echoIds, echoPatch);
          }
          console.log(`[Zalo→TG] Skip echo self message (${msg.data.msgId})`);
          return;
        }
        // Real self message from Zalo app — fall through and forward to Telegram
      }

      // Skip duplicate deliveries — Zalo re-emits the same message event when
      // someone reacts (❤️, 👍, etc.), causing the same content to be forwarded
      // multiple times. Check both the persistent store AND the in-flight set
      // (handles concurrent re-emits that arrive before any is saved to msgStore).
      const _primaryMsgId = msg.data.msgId;
      if (_primaryMsgId) {
        if (msgStore.getTgMsgId(_primaryMsgId) !== undefined || _inFlightMsgIds.has(_primaryMsgId)) {
          console.log(`[Zalo→TG] Skip duplicate/reaction re-emit msgId=${_primaryMsgId}`);
          return;
        }
        _inFlightMsgIds.add(_primaryMsgId);
        // Auto-remove from in-flight after 10 s (msgStore.save will be the permanent record)
        setTimeout(() => _inFlightMsgIds.delete(_primaryMsgId), 10_000);
      }

      const zaloId     = msg.threadId;
      const type       = msg.type as 0 | 1;
      const ownUid     = String(api.getOwnId?.() ?? '');
      const senderUid  = msg.isSelf && ownUid ? ownUid : (msg.data.uidFrom ?? '');
      const senderName = msg.isSelf ? 'Bạn' : (msg.data.dName ?? msg.data.uidFrom);
      const msgType    = msg.data.msgType ?? ZALO_MSG_TYPES.TEXT;

      if (msgType !== 'chat.delete') {
        trackedUploadIds = acquireInFlightUploadIds([
          msg.data.msgId ? String(msg.data.msgId).trim() : '',
          msg.data.realMsgId ? String(msg.data.realMsgId).trim() : '',
          msg.data.cliMsgId ? String(msg.data.cliMsgId).trim() : '',
        ]);
      }

      // Skip threads explicitly excluded via ZALO_EXCLUDE_THREADS (issue #61)
      if (config.zalo.excludeThreads[`${type}:${zaloId}`]) {
        console.log(`[Zalo→TG] Skip excluded thread ${zaloId} (type=${type})`);
        return;
      }

      // Skip local clear-chat / unmapped-thread delete events before hitting Zalo APIs or creating zombie topics
      if (msgType === 'chat.delete' && (type === ThreadType.User || !store.getTopicByZalo(zaloId, type))) {
        return;
      }

      if (type === ThreadType.Group && await isMutedZaloGroup(api, zaloId)) {
        console.log(`[Zalo→TG] Skip muted group ${zaloId}`);
        return;
      }

      // Mirror Zalo's mute → deliver this thread silently on Telegram. Computed
      // once here (before any message-type branch) so every send path can use it.
      const zaloMuteUntil = await getZaloMuteUntilForThread(api, zaloId, type);
      const silent = zaloMuteUntil > 0;

      // Pre-populate member cache the first time we see a new group
      if (type === 1 && !_memberCacheLoaded.has(zaloId)) {
        _memberCacheLoaded.add(zaloId);
        void populateGroupMemberCache(api, zaloId);
      }

      // Auto-reply (offline mode): answer incoming text DMs when enabled.
      // Fire-and-forget; only 1-1 threads are answered (see autoReply.ts).
      // Gate on TEXT so we never auto-reply to stickers/media/system events.
      if (!msg.isSelf && msgType === ZALO_MSG_TYPES.TEXT) {
        void maybeAutoReply(api, zaloId, type);
      }

      // Parse content early so we can start media download in parallel with topic resolution
      const { text, media } = parseContent(msg.data.content);

      // Determine media URL eagerly (before topic lookup) so download starts immediately
      const _eagerMediaUrl = (() => {
        if (msgType === ZALO_MSG_TYPES.VIDEO || msgType === ZALO_MSG_TYPES.VOICE ||
            msgType === ZALO_MSG_TYPES.GIF   || msgType === ZALO_MSG_TYPES.FILE) return media.href;
        // Photos are deliberately downloaded after the short album debounce.
        // Starting one eager download per event leaks temp files when several
        // events are merged into a single Telegram media group.
        return undefined;
      })();
      const _extGuess = _eagerMediaUrl
        ? (path.extname(_eagerMediaUrl.split('?')[0] ?? '').toLowerCase()
          || (msgType === ZALO_MSG_TYPES.VIDEO ? '.mp4' : '.bin'))
        : '.bin';
      // Start download immediately; we'll await it inside the type-specific branch
      const earlyDlPromise = _eagerMediaUrl
        ? downloadToTemp(_eagerMediaUrl, `dl_${Date.now()}${_extGuess}`)
        : null;

      // Resolve display name:
      //   - Group: use group name from getGroupInfo for topic, but use the sender's
      //     contact-book name in message captions/headers when available.
      //   - DM: use the PEER's contact-book name (zaloId = peer UID), not the raw sender dName.
      // NOTE: We do NOT pass `senderName` (msg.data.dName) as fallback to
      // resolveUserDisplayName because Zalo's dName field is unreliable — it can
      // contain filenames or metadata (e.g. "My Documents") instead of the sender's
      // real name. The default fallback chain (UID → 'ai đó') is safer.
      let displayName = senderName;
      let bridgeSenderName = msg.isSelf
        ? senderName
        : await resolveUserDisplayName(api, senderUid, 'ai đó', type === ThreadType.Group ? zaloId : undefined);
      let groupAvatarUrl: string | undefined;
      if (type === ThreadType.Group) {
        const info = await getCachedGroupInfo(api, zaloId);
        displayName = info.name || senderName;
        groupAvatarUrl = info.avt;
      } else {
        // For DMs, zaloId is the peer's UID — resolve their real name for the topic name.
        // bridgeSenderName is already set correctly above (sender's name, or 'Bạn' if isSelf).
        const realName = await resolveUserDisplayName(api, zaloId);
        displayName = realName;
      }

      // Keep userCache up-to-date so TG→Zalo mention resolution works.
      // Use the resolved bridgeSenderName rather than the raw senderName (dName)
      // to avoid caching metadata-like values (e.g. "My Documents").
      if (type === ThreadType.Group && senderUid) {
        userCache.saveForGroup(senderUid, bridgeSenderName, zaloId);
      } else if (senderUid) {
        userCache.save(senderUid, bridgeSenderName);
      }

      const topicId = await getOrCreateTopic(zaloId, type, displayName, groupAvatarUrl);

      // Resolve Telegram reply target from incoming Zalo quote (if any)
      let tgReplyMsgId: number | undefined;
      if (msg.data.quote) {
        // Zalo sets globalMsgId=0 for DMs — fall back to cliMsgId in that case.
        // Build a list of candidate IDs to try in order.
        const _candidateIds: string[] = [];
        const _g = msg.data.quote.globalMsgId;
        const _c = msg.data.quote.cliMsgId;
        if (_g && _g !== 0) _candidateIds.push(String(_g));
        if (_c && _c !== 0) _candidateIds.push(String(_c));

        for (const globalId of _candidateIds) {
          if (tgReplyMsgId !== undefined) break;
          // Primary: messages received from Zalo and forwarded to TG.
          // IMPORTANT: Zalo globalMsgId is NOT unique across groups — validate the found
          // mapping belongs to the same thread to avoid quoting a message from a different group.
          const _candidateTg = msgStore.getTgMsgId(globalId);
          if (_candidateTg !== undefined) {
            const _quoteData = msgStore.getQuote(_candidateTg);
            if (!_quoteData || _quoteData.zaloId === zaloId) {
              tgReplyMsgId = _candidateTg;
              break;
            } else {
              console.warn(`[Zalo→TG] Quote msgId=${globalId} maps to thread ${_quoteData.zaloId} but current thread is ${zaloId} — ignoring stale cross-group mapping`);
            }
          }
          // Fallback: messages we sent from TG to Zalo (reverse lookup), also validate thread
          const _sentTg = sentMsgStore.getByZaloMsgId(globalId);
          if (_sentTg !== undefined) {
            const _sentInfo = sentMsgStore.get(_sentTg);
            if (!_sentInfo || _sentInfo.zaloId === zaloId) {
              tgReplyMsgId = _sentTg;
              break;
            }
          }
        }
      }

      // Base TG send options (with optional replyTo & silent)
      const tgBase: TgSendBase = {
        threadId: topicId,
        ...(tgReplyMsgId !== undefined ? { replyTo: tgReplyMsgId } : {}),
        ...(silent ? { silent: true } : {}),
      };
      void syncTelegramTopicMute(topicId, zaloMuteUntil);

      const isGroupIncoming = type === ThreadType.Group && !msg.isSelf;
      const caption = isGroupIncoming ? groupCaption(bridgeSenderName) : '';
      const tgOpts: TgSendOptions = { ...tgBase, ...(caption ? { caption } : {}) };

      // Build quote data + mapping helper — saved after every successful TG send
      const zaloMsgIds = [
        msg.data.msgId,
        ...(msg.data.realMsgId && msg.data.realMsgId !== msg.data.msgId ? [msg.data.realMsgId] : []),
        ...(msg.data.cliMsgId && msg.data.cliMsgId !== msg.data.msgId ? [msg.data.cliMsgId] : []),
      ];
      const zaloQuoteData: ZaloQuoteData = {
        msgId:    msg.data.msgId,
        cliMsgId: msg.data.cliMsgId ?? '',
        uidFrom:  senderUid,
        ts:       msg.data.ts,
        msgType:  msgType,
        // For text messages (content is a plain string), keep it as-is so zca-js
        // can send it as qmsg. For media messages (photo, video, etc.), store the
        // parsed object so prepareQMSGAttach builds a correct thumbnail reference
        // (thumb/href fields) instead of receiving a raw JSON string.
        content:  text !== null
          ? (msg.data.content as string)
          : (media as Record<string, unknown>),
        ttl:      msg.data.ttl ?? 0,
        zaloId,
        threadType: type,
      };
      const saveTgMapping = (sent: Message) => {
        if (!sent.id) return;
        msgStore.save(sent.id, zaloMsgIds, zaloQuoteData);
        if (msg.isSelf) {
          sentMsgStore.save(sent.id, { msgIds: zaloMsgIds, zaloId, threadType: type });
        }
      };

      const sendHtmlMessageWithFallback = async (
        htmlText: string,
        options?: { preferUserBot?: boolean; disableWebPreview?: boolean },
      ): Promise<void> => {
        const sent = await sendTg(
          (client, wrapSend) => sendHtmlText(client, config.telegram.groupId, htmlText, {
            ...tgBase,
            disableWebPreview: options?.disableWebPreview,
            wrapSend,
          }),
          { preferUser: options?.preferUserBot ?? msg.isSelf, threadId: topicId },
        );
        saveTgMapping(sent);
      };

      const sendPhotoWithFallback = async (
        localPath: string,
        captionHtml?: string,
      ): Promise<void> => {
        const sent = await sendTg(
          (client, wrapSend) => sendPhotoFile(client, config.telegram.groupId, localPath, {
            ...tgBase,
            caption: captionHtml || undefined,
            wrapSend,
          }),
          { preferUser: msg.isSelf, threadId: topicId },
        );
        saveTgMapping(sent);
      };

      // ── 1. Plain text / rich text ─────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.TEXT || (text !== null)) {
        // Zalo rich-text messages still use msgType "webchat", but content is
        // an object like { title, action: "rtf", params: "{styles:...}" }.
        // Without using media.title here, formatted announcements silently drop.
        const body = text
          ?? ((typeof msg.data.content === 'string' ? msg.data.content : '')
            || media.title
            || '');
        if (!body.trim()) return;
        const mentions = msg.data.mentions;

        // Parse Zalo text-style metadata (bold, italic, underline, strike).
        // Rich text may store styles in msg.data.textProperties OR media.params.
        let styles: ZaloStyle[] | undefined;
        for (const rawProps of [
          (msg.data as unknown as Record<string, unknown>).textProperties,
          media.params,
        ]) {
          try {
            if (typeof rawProps === 'string' && rawProps) {
              const parsed = JSON.parse(rawProps) as { styles?: ZaloStyle[] };
              if (Array.isArray(parsed.styles) && parsed.styles.length > 0) {
                styles = parsed.styles;
                break;
              }
            }
          } catch { /* ignore malformed style metadata */ }
        }

        const safeBody = truncate(body);
        const safeStyles = styles
          ?.filter(s => s.start < safeBody.length)
          .map(s => ({ ...s, len: Math.min(s.len, safeBody.length - s.start) }));
        const safeMentions = mentions
          ?.filter(m => m.pos < safeBody.length)
          .map(m => {
            const len = Math.min(m.len, safeBody.length - m.pos);
            const contactName = m.type === 0
              ? (friendsCache.get(m.uid)?.alias?.trim()
                || friendsCache.get(m.uid)?.displayName?.trim()
                || aliasCache.get(m.uid)?.trim())
              : undefined;
            return {
              ...m,
              len,
              label: contactName ? `@${contactName}` : undefined,
            };
          });
        const bodyHtml = (safeMentions?.length || safeStyles?.length)
          ? applyZaloMarkupHtml(safeBody, safeMentions, safeStyles)
          : escapeHtml(safeBody);

        if (type === ThreadType.User && isZaloFriendSystemNotice(safeBody)) {
          const needsDot = !/[.!?…]$/.test(safeBody.trim());
          await sendHtmlMessageWithFallback(`<i>🤝 ${bodyHtml}${needsDot ? '.' : ''}</i>`);
          return;
        }

        // ĐỊNH DẠNG SẠCH: Chỉ tin nhắn nhóm của người khác mới kèm tên sender,
        // DM và tin bạn gửi (isSelf) giữ raw text, không có tiền tố.
        const tgText = isGroupIncoming
          ? formatGroupMsgHtml(bridgeSenderName, bodyHtml)
          : bodyHtml;

        await sendHtmlMessageWithFallback(tgText);
        return;
      }

      // ── 2. Photo / Image ───────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.PHOTO) {
        // Prefer HD, but retain normal/thumb variants because individual Zalo
        // CDN URLs can expire independently.
        let hdUrl: string | undefined;
        if (media.params) {
          try {
            const p = JSON.parse(media.params) as { hd?: string };
            if (p.hd) hdUrl = p.hd;
          } catch { /* ignore */ }
        }
        const photoUrls = Array.from(new Set(
          [hdUrl, media.href, media.thumb]
            .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
            .map(candidate => candidate.trim()),
        ));
        const url = photoUrls[0];
        if (!url) { console.warn('[ZaloHandler] Photo: no URL found in content:', media); return; }

        // Caption attached to the photo by the sender (Zalo stores it in the `title` field)
        const photoCaption = media.title?.trim() || undefined;

        const childnumber: number = (media as { childnumber?: number }).childnumber ?? 0;
        const albumKey = `${zaloId}:${senderUid}`;

        console.log(`[ZaloHandler] Photo: msgId=${msg.data.msgId} childnumber=${childnumber} group=${type === 1} url=${url.substring(0, 80)}...`);

        // If childnumber > 0 OR there's already a buffer for this key → album mode
        // (detected via the add callback which reuses or creates the buffer)

        const uniquePhotoMsgIds = Array.from(new Set(zaloMsgIds.filter(id => id && id !== '0')));
        acquireInFlightUploadIds(uniquePhotoMsgIds);

        zaloAlbumStore.add(
          albumKey,
          url,
          uniquePhotoMsgIds,
          photoCaption,
          { senderName: bridgeSenderName, topicId, tgBase, zaloQuote: zaloQuoteData },
          async (buf) => {
            const bufMsgIds = buf.items.flatMap(item => item.msgIds);
            try {
            if (buf.items.length === 1) {
              // Single photo
              const item = buf.items[0]!;
              let localPath: string;
              try {
                localPath = await downloadToTempFromCandidates(
                  [item.url, ...item.fallbackUrls],
                  `photo_${Date.now()}.jpg`,
                );
              } catch (dlErr) {
                console.warn('[ZaloHandler] Photo download failed after retries:', dlErr);
                await sendBotText(
                  `${isGroupIncoming ? `${groupCaption(buf.senderName)}\n` : ''}<i>⚠️ Không thể tải ảnh từ Zalo (lỗi mạng). Vui lòng yêu cầu gửi lại.</i>`,
                  buf.tgBase,
                ).catch(notifyErr => console.error('[ZaloHandler] Failed to send photo-download-failure notice:', notifyErr));
                return;
              }
              const photoCaptionText = isGroupIncoming
                ? (buf.caption ? `${groupCaption(buf.senderName)}\n${escapeHtml(buf.caption)}` : groupCaption(buf.senderName))
                : (buf.caption ? escapeHtml(buf.caption) : undefined);

              try {
                const sent = await sendTg(
                  (client, wrapSend) => sendPhotoFile(client, config.telegram.groupId, localPath, {
                    ...buf.tgBase,
                    caption: photoCaptionText,
                    wrapSend,
                  }),
                  { preferUser: msg.isSelf, threadId: buf.topicId },
                );
                // Use buf.zaloQuote which already has the correct cliMsgId and
                // parsed media content object (not raw JSON string).
                msgStore.save(sent.id, buf.items[0]!.msgIds, buf.items[0]!.zaloQuote!);
                if (msg.isSelf) {
                  sentMsgStore.save(sent.id, { msgIds: buf.items[0]!.msgIds, zaloId, threadType: type });
                }
                console.log(`[Zalo→TG] Photo sent: topic=${buf.topicId} msgId=${sent.id}`);
              } finally { await cleanTemp(localPath); }
            } else {
              // Multi-photo album — cap concurrent downloads to avoid exhausting
              // the OS TCP connection pool (unbounded Promise.allSettled on large
              // albums causes ETIMEDOUT on later connections against Zalo's CDN).
              const localPaths: string[] = [];
              try {
                const dlTasks = buf.items.map(item =>
                  () => downloadToTempFromCandidates(
                    [item.url, ...item.fallbackUrls],
                    `photo_${Date.now()}.jpg`,
                  ));
                const dlResults = await runWithConcurrency(dlTasks, 4); // max 4 simultaneous HTTPS connections
                const downloaded = dlResults.flatMap((r, index) => {
                  if (r.status === 'fulfilled') return [{ localPath: r.value, item: buf.items[index]! }];
                  console.warn('[ZaloHandler] Album: skipping failed photo download:', r.reason);
                  return [];
                });
                if (downloaded.length === 0) {
                  console.warn(`[ZaloHandler] Album: all ${buf.items.length} photo download(s) failed — notifying user`);
                  await sendBotText(
                    `${isGroupIncoming ? `${groupCaption(buf.senderName)}\n` : ''}<i>⚠️ Không thể tải ${buf.items.length} ảnh từ Zalo (lỗi mạng). Vui lòng yêu cầu gửi lại.</i>`,
                    buf.tgBase,
                  ).catch(notifyErr => console.error('[ZaloHandler] Failed to send album-download-failure notice:', notifyErr));
                  return;
                }
                localPaths.push(...downloaded.map(d => d.localPath));
                const captionText = isGroupIncoming
                  ? (buf.caption ? `${groupCaption(buf.senderName)}\n${escapeHtml(buf.caption)}` : groupCaption(buf.senderName))
                  : (buf.caption ? escapeHtml(buf.caption) : undefined);

                const itemsToSend = downloaded.map((d, index) => ({
                  localPath: d.localPath,
                  caption: index === 0 ? captionText : undefined,
                }));
                const sentMsgs = await sendTg(
                  (client, wrapSend) => sendPhotoGroup(client, config.telegram.groupId, itemsToSend, {
                    ...buf.tgBase,
                    wrapSend,
                  }),
                  { preferUser: msg.isSelf, threadId: buf.topicId },
                );
                for (let i = 0; i < sentMsgs.length && i < downloaded.length; i++) {
                  const sent = sentMsgs[i]!;
                  const item = downloaded[i]!.item;
                  msgStore.save(sent.id, item.msgIds, item.zaloQuote!);
                  if (msg.isSelf) {
                    sentMsgStore.save(sent.id, { msgIds: item.msgIds, zaloId, threadType: type });
                  }
                }
                console.log(`[Zalo→TG] Photo album sent: topic=${buf.topicId} photos=${sentMsgs.length}`);
              } finally {
                for (const lp of localPaths) await cleanTemp(lp);
              }
            }
            } finally {
              releaseInFlightAndFlushPendingDeletes(bufMsgIds);
            }
          },
          childnumber,
          photoUrls.slice(1),
        );

        return;
      }

      // ── 2b. Doodle (sketch/drawing) ────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.DOODLE) {
        const url = media.href || media.thumb;
        if (!url) { console.warn('[ZaloHandler] Doodle: no URL'); return; }
        const localPath = await downloadToTemp(url, `doodle_${Date.now()}.jpg`);
        try {
          await sendPhotoWithFallback(localPath, tgOpts.caption);
        } finally { await cleanTemp(localPath); }
        return;
      }


      if (msgType === ZALO_MSG_TYPES.GIF) {
        const url = media.href || media.thumb;
        if (!url) {
          console.warn('[ZaloHandler] GIF: no URL found in content:', media);
          return;
        }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.mp4';
        let localPath: string;
        try {
          localPath = await (earlyDlPromise ?? downloadToTemp(url, `gif_${Date.now()}${ext}`));
        } catch (dlErr) {
          console.warn('[ZaloHandler] GIF download failed after retries:', dlErr);
          await sendBotText(
            `${caption ? `${caption}\n` : ''}<i>⚠️ Không thể tải GIF từ Zalo (lỗi mạng). Vui lòng yêu cầu gửi lại.</i>`,
            tgBase,
          ).catch(notifyErr => console.error('[ZaloHandler] Failed to send GIF-download-failure notice:', notifyErr));
          return;
        }
        const gifSize = await getFileSize(localPath);
        const isLarge = gifSize >= LARGE_MEDIA_LOG_BYTES;
        try {
          if (isLarge) {
            console.log(`[Zalo→TG] GIF upload: topic=${topicId} path=${localPath} size=${formatBytes(gifSize)}`);
          }
          const sent = await sendAnimationWithFallback(
            localPath,
            { ...tgBase, caption: caption || undefined },
            `zalo_gif${ext}`,
            msg.isSelf,
          );
          saveTgMapping(sent);
          console.log(`[Zalo→TG] GIF sent: topic=${topicId} msgId=${sent.id}${isLarge ? ` size=${formatBytes(gifSize)}` : ''}`);
        } finally { await cleanTemp(localPath, isLarge ? '[Zalo→TG]' : undefined); }
        return;
      }

      // ── 4 & 5. File / Video ────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.FILE || msgType === ZALO_MSG_TYPES.VIDEO) {
        const isVideo = msgType === ZALO_MSG_TYPES.VIDEO;
        const kind = isVideo ? 'Video' : 'File';
        const url = media.href;
        const fileName = isVideo ? `video_${Date.now()}.mp4` : (media.title ?? `file_${Date.now()}`);
        if (!url) {
          console.warn(`[ZaloHandler] ${kind}: no URL found in content:`, media);
          return;
        }
        console.log(`[Zalo→TG] ${kind} download: topic=${topicId}${isVideo ? '' : ` name="${fileName}"`}`);
        let localPath: string;
        try {
          localPath = await (earlyDlPromise ?? downloadToTemp(url, fileName));
        } catch (dlErr) {
          console.warn(`[ZaloHandler] ${kind} download failed after retries: ${fileName}`, dlErr);
          const failLabel = isVideo ? 'video' : `file <b>${escapeHtml(fileName)}</b>`;
          await sendBotText(
            `${caption ? `${caption}\n` : ''}<i>⚠️ Không thể tải ${failLabel} từ Zalo (lỗi mạng). Vui lòng yêu cầu gửi lại.</i>`,
            tgBase,
          ).catch(notifyErr => console.error(`[ZaloHandler] Failed to send ${kind.toLowerCase()}-download-failure notice:`, notifyErr));
          return;
        }
        try {
          const fileSize = await getFileSize(localPath);
          const rawExt = path.extname(localPath).toLowerCase();
          const outName = isVideo
            ? `video_${Date.now()}${rawExt && rawExt !== '.bin' ? rawExt : '.mp4'}`
            : sanitizeFileName(fileName);
          console.log(`[Zalo→TG] ${kind} upload: topic=${topicId} path=${localPath} size=${formatBytes(fileSize)}`);
          const sent = await sendTg(
            (client, wrapSend) => isVideo
              ? sendVideoFile(client, config.telegram.groupId, localPath, { ...tgOpts, fileName: outName, wrapSend })
              : sendDocumentFile(client, config.telegram.groupId, localPath, { ...tgOpts, fileName: outName, wrapSend }),
            { preferUser: msg.isSelf, threadId: topicId },
          );
          saveTgMapping(sent);
          console.log(`[Zalo→TG] ${kind} sent: topic=${topicId} msgId=${sent.id}${isVideo ? '' : ` name="${fileName}"`} size=${formatBytes(fileSize)}`);
        } finally { await cleanTemp(localPath, '[Zalo→TG]'); }
        return;
      }

      // ── 6. Voice ───────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.VOICE) {
        const url = media.href;
        if (!url) { console.warn('[ZaloHandler] Voice: no URL found in content:', media); return; }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.m4a';
        console.log(`[Zalo→TG] Voice download: topic=${topicId}`);
        let localPath: string;
        try {
          localPath = await (earlyDlPromise ?? downloadToTemp(url, `voice_${Date.now()}${ext}`));
        } catch (dlErr) {
          console.warn('[ZaloHandler] Voice download failed after retries:', dlErr);
          await sendBotText(
            `${caption ? `${caption}\n` : ''}<i>⚠️ Không thể tải tin nhắn thoại từ Zalo (lỗi mạng). Vui lòng yêu cầu gửi lại.</i>`,
            tgBase,
          ).catch(notifyErr => console.error('[ZaloHandler] Failed to send voice-download-failure notice:', notifyErr));
          return;
        }
        try {
          const voiceSize = await getFileSize(localPath);
          console.log(`[Zalo→TG] Voice upload: topic=${topicId} path=${localPath} size=${formatBytes(voiceSize)}`);
          const sent = await sendVoiceWithFallback(
            localPath,
            tgOpts,
            path.basename(localPath),
            msg.isSelf,
          );
          saveTgMapping(sent);
          console.log(`[Zalo→TG] Voice sent: topic=${topicId} msgId=${sent.id} size=${formatBytes(voiceSize)}`);
        } finally { await cleanTemp(localPath, '[Zalo→TG]'); }
        return;
      }

      // ── 7. Sticker – fetch real URL via getStickersDetail ──────────────────
      if (msgType === ZALO_MSG_TYPES.STICKER) {
        const stickerId = Number(media.id);
        if (!Number.isFinite(stickerId) || stickerId <= 0) {
          console.warn('[ZaloHandler] Sticker: no id in content:', media);
          return;
        }

        const sendPlaceholder = async (reason: string): Promise<void> => {
          const sent = await sendBotText(
            `${isGroupIncoming ? `${groupCaption(bridgeSenderName)}\n` : ''}<i>🧩 Sticker Zalo #${stickerId}.</i>`,
            tgBase,
          );
          saveTgMapping(sent);
          console.warn(`[ZaloHandler] Sticker #${stickerId} forwarded as placeholder: ${reason}`);
        };

        // Group incoming stickers use a 2-message format sent back-to-back:
        //   1) "<b><i>SenderName</i>:</b>" (carries replyTo quote if any, sent silently)
        //   2) Native Sticker (or MP4 Animation fallback)
        const groupHeaderHtml = isGroupIncoming
          ? groupCaption(bridgeSenderName)
          : undefined;
        const stickerMsgBase: TgSendOptions = {
          threadId: topicId,
          ...(tgBase.silent ? { silent: true } : {}),
          ...(!groupHeaderHtml && tgBase.replyTo !== undefined ? { replyTo: tgBase.replyTo } : {}),
        };

        const deliverPreparedNativeSticker = async (opts: {
          stickerPath: string;
          kind: StickerMediaKind;
          fileName: string;
          width: number;
          height: number;
          duration?: number;
          buildMp4Fallback?: () => Promise<{ path: string; width: number; height: number; duration: number; elapsedMs: number }>;
        }): Promise<Message> => {
          const { stickerPath, kind, fileName, width, height, duration, buildMp4Fallback } = opts;
          return sendTg(async (client, wrapSend) => {
            const { uploaded } = await uploadStickerFile(client, stickerPath, { fileName, kind });
            return withTopicSendLock(topicId, async () => {
              if (groupHeaderHtml) {
                await sendHtmlText(client, config.telegram.groupId, groupHeaderHtml, {
                  ...tgBase,
                  silent: true,
                  wrapSend,
                });
              }

              try {
                return await sendUploadedStickerFile(client, config.telegram.groupId, uploaded, {
                  ...stickerMsgBase,
                  fileName,
                  kind,
                  width,
                  height,
                  duration,
                  wrapSend,
                });
              } catch (stickerRpcErr) {
                if (kind === 'webm' && buildMp4Fallback) {
                  console.warn(`[Zalo→TG] Native .webm sticker #${stickerId} rejected by Telegram RPC; falling back to MP4 animation:`, stickerRpcErr);
                  const mp4 = await buildMp4Fallback();
                  try {
                    const mp4FileName = `zalo_sticker_${stickerId}.mp4`;
                    try {
                      return await sendAnimationFile(client, config.telegram.groupId, mp4.path, {
                        ...stickerMsgBase,
                        fileName: mp4FileName,
                        fileMime: 'video/mp4',
                        width: mp4.width,
                        height: mp4.height,
                        duration: mp4.duration,
                        wrapSend,
                      });
                    } catch (animErr) {
                      console.warn(`[Zalo→TG] MP4 animation rejected for sticker #${stickerId}; trying video:`, animErr);
                      return await sendVideoFile(client, config.telegram.groupId, mp4.path, {
                        ...stickerMsgBase,
                        fileName: mp4FileName,
                        wrapSend,
                      });
                    }
                  } finally {
                    await cleanTemp(mp4.path);
                  }
                }

                if (kind === 'webp') {
                  console.warn(`[ZaloHandler] Native WebP sticker #${stickerId} rejected; sending as photo:`, stickerRpcErr);
                  return await sendPhotoFile(client, config.telegram.groupId, stickerPath, {
                    ...stickerMsgBase,
                    fileName,
                    wrapSend,
                  });
                }

                throw stickerRpcErr;
              }
            });
          }, { preferUser: msg.isSelf, threadId: topicId });
        };

        const deliverPreparedMp4Fallback = async (mp4: {
          path: string;
          width: number;
          height: number;
          duration: number;
        }): Promise<Message> => {
          const mp4FileName = `zalo_sticker_${stickerId}.mp4`;
          return sendTg(async (client, wrapSend) => {
            const uploaded = await uploadLocalFile(client, mp4.path, mp4FileName, false, 'video/mp4');
            return withTopicSendLock(topicId, async () => {
              if (groupHeaderHtml) {
                await sendHtmlText(client, config.telegram.groupId, groupHeaderHtml, {
                  ...tgBase,
                  silent: true,
                  wrapSend,
                });
              }
              try {
                return await sendUploadedAnimationFile(client, config.telegram.groupId, uploaded, {
                  ...stickerMsgBase,
                  fileName: mp4FileName,
                  width: mp4.width,
                  height: mp4.height,
                  duration: mp4.duration,
                  wrapSend,
                });
              } catch (animErr) {
                console.warn(`[Zalo→TG] MP4 animation rejected for sticker #${stickerId}; trying video:`, animErr);
                return await sendVideoFile(client, config.telegram.groupId, mp4.path, {
                  ...stickerMsgBase,
                  fileName: mp4FileName,
                  wrapSend,
                });
              }
            });
          }, { preferUser: msg.isSelf, threadId: topicId });
        };

        try {
          let detail: Awaited<ReturnType<typeof api.getStickersDetail>>[number] | undefined =
            (await api.getStickersDetail(stickerId))[0];
          const cateId = Number(media.cateId ?? media.catId);
          if (!detail && Number.isFinite(cateId) && cateId > 0) {
            // getStickersDetail() swallows individual request failures and can
            // return []; the category endpoint is a reliable second source.
            const category = await api.getStickerCategoryDetail(cateId);
            detail = category.find(item => Number(item.id) === stickerId);
          }

          if (!detail) {
            await sendPlaceholder('sticker detail API returned no data');
            return;
          }

          const sendStaticAsWebp = async (
            sourcePath: string,
            spriteLayout?: ReturnType<typeof getSpriteSheetLayout>,
          ): Promise<void> => {
            const webp = await convertImageToStickerWebp(sourcePath, spriteLayout);
            try {
              const sent = await deliverPreparedNativeSticker({
                stickerPath: webp.path,
                kind: 'webp',
                fileName: `zalo_sticker_${stickerId}.webp`,
                width: webp.width,
                height: webp.height,
              });
              saveTgMapping(sent);
              console.log(
                `[Zalo→TG] Static sticker sent: stickerId=${stickerId} ${webp.width}x${webp.height} ${formatBytes(webp.sizeBytes)} convert=${webp.elapsedMs}ms msgId=${sent.id}`,
              );
            } finally {
              await cleanTemp(webp.path);
            }
          };

          const deliverAnimatedResult = async (
            label: string,
            convertWebm: () => Promise<WebmStickerResult>,
            convertMp4: () => Promise<{ path: string; width: number; height: number; duration: number; elapsedMs: number }>,
          ): Promise<void> => {
            let webmPath: string | undefined;
            let mp4Path: string | undefined;
            try {
              const webmResult = await convertWebm();
              if (webmResult.ok) {
                webmPath = webmResult.path;
                const sent = await deliverPreparedNativeSticker({
                  stickerPath: webmPath,
                  kind: 'webm',
                  fileName: `zalo_sticker_${stickerId}.webm`,
                  width: webmResult.width,
                  height: webmResult.height,
                  duration: webmResult.duration,
                  buildMp4Fallback: convertMp4,
                });
                saveTgMapping(sent);
                console.log(
                  `[Zalo→TG] ${label} sent: stickerId=${stickerId} ${webmResult.width}x${webmResult.height} ${formatBytes(webmResult.sizeBytes)} retried=${webmResult.retried} convert=${webmResult.elapsedMs}ms msgId=${sent.id}`,
                );
                return;
              }

              console.warn(
                `[Zalo→TG] ${label} #${stickerId} still >256KB (${formatBytes(webmResult.sizeBytes)}) after 1 re-encode in ${webmResult.elapsedMs}ms; falling back to MP4 animation`,
              );
              const mp4 = await convertMp4();
              mp4Path = mp4.path;
              const sent = await deliverPreparedMp4Fallback(mp4);
              saveTgMapping(sent);
              console.log(
                `[Zalo→TG] ${label} MP4 fallback sent: stickerId=${stickerId} ${mp4.width}x${mp4.height} convert=${mp4.elapsedMs}ms msgId=${sent.id}`,
              );
            } finally {
              if (mp4Path) await cleanTemp(mp4Path);
              if (webmPath) await cleanTemp(webmPath);
            }
          };

          const isAnimated = Boolean(detail.stickerSpriteUrl && Number(detail.totalFrames) > 1);
          if (isAnimated) {
            let spritePath: string | undefined;
            try {
              spritePath = await downloadToTemp(
                detail.stickerSpriteUrl,
                `sticker_sprite_${Date.now()}.png`,
              );
              const totalFrames = Number(detail.totalFrames);
              const frameDurationMs = Number(detail.duration);
              await deliverAnimatedResult(
                'Animated sticker',
                () => convertSpriteSheetToWebmSticker(spritePath!, totalFrames, frameDurationMs),
                () => convertSpriteSheetToMp4(spritePath!, totalFrames, frameDurationMs),
              );
              return;
            } catch (animatedErr) {
              console.warn(`[ZaloHandler] Animated sticker #${stickerId} WebM/MP4 conversion failed; using static WebP frame:`, animatedErr);
              if (spritePath) {
                try {
                  const dims = await imageSizeFromFile(spritePath);
                  if (dims.width && dims.height) {
                    const layout = getSpriteSheetLayout(dims.width, dims.height, Number(detail.totalFrames));
                    await sendStaticAsWebp(spritePath, layout.frames > 1 ? layout : undefined);
                    return;
                  }
                } catch (spriteStaticErr) {
                  console.warn(`[ZaloHandler] Static sprite crop fallback failed for #${stickerId}:`, spriteStaticErr);
                }
              }
            } finally {
              if (spritePath) await cleanTemp(spritePath);
            }
          }

          const url = detail.stickerWebpUrl || detail.stickerUrl || detail.stickerSpriteUrl;
          if (!url) {
            await sendPlaceholder('sticker detail has no media URL');
            return;
          }
          const ext = path.extname(new URL(url).pathname).toLowerCase() || '.png';
          const localPath = await downloadToTemp(url, `sticker_${Date.now()}${ext}`);
          try {
            if (await isAnimatedImageFile(localPath)) {
              try {
                await deliverAnimatedResult(
                  'Animated image sticker',
                  () => convertAnimatedImageToWebmSticker(localPath),
                  () => convertAnimatedImageToMp4(localPath),
                );
                return;
              } catch (animImgErr) {
                console.warn(`[ZaloHandler] Animated image sticker #${stickerId} conversion failed; using static WebP frame:`, animImgErr);
              }
            }

            let spriteLayout: ReturnType<typeof getSpriteSheetLayout> | undefined;
            if (url === detail.stickerSpriteUrl && !detail.stickerWebpUrl && !detail.stickerUrl) {
              try {
                const dims = await imageSizeFromFile(localPath);
                if (dims.width && dims.height) {
                  const candidate = getSpriteSheetLayout(dims.width, dims.height, Number(detail.totalFrames));
                  if (candidate.frames > 1) spriteLayout = candidate;
                }
              } catch { /* fallback to whole image */ }
            }
            await sendStaticAsWebp(localPath, spriteLayout);
          } finally {
            await cleanTemp(localPath);
          }
        } catch (stickerErr) {
          console.error('[ZaloHandler] Sticker fetch error:', stickerErr);
          const reason = stickerErr instanceof Error ? stickerErr.message : String(stickerErr);
          await sendPlaceholder(reason).catch(placeholderErr => {
            console.error('[ZaloHandler] Sticker placeholder failed:', placeholderErr);
          });
        }
        return;
      }

      const deliverContactCard = async (initialCard: ZaloContactCard): Promise<void> => {
        const uid = initialCard.uid ?? '';
        let contactName = initialCard.name;
        if (uid && !contactName) {
          contactName = userCache.getName(uid) ?? undefined;
          if (!contactName) {
            try {
              const resp = await api.getUserInfo(uid) as {
                changed_profiles?: Record<string, { displayName?: string }>;
              };
              const uidKey = uid.includes('_') ? uid : `${uid}_0`;
              contactName = resp?.changed_profiles?.[uidKey]?.displayName ?? undefined;
              if (contactName) userCache.save(uid, contactName);
            } catch { /* non-fatal */ }
          }
        }
        const resolvedCard: ZaloContactCard = {
          ...initialCard,
          name: contactName || uid || undefined,
        };
        const body = formatZaloContactCardHtml(resolvedCard);
        const fullHtml = isGroupIncoming ? formatGroupMsgHtml(bridgeSenderName, body) : body;

        if (resolvedCard.qrUrl) {
          let localPath: string | undefined;
          try {
            localPath = await downloadToTemp(resolvedCard.qrUrl, `qr_${Date.now()}.jpg`);
            await sendPhotoWithFallback(localPath, fullHtml);
            return;
          } catch (qrErr) {
            console.warn('[Zalo→TG] ContactCard QR download/send failed, fallback to text:', qrErr);
          } finally {
            if (localPath) await cleanTemp(localPath).catch(() => undefined);
          }
        }

        await sendHtmlMessageWithFallback(fullHtml, { disableWebPreview: true });
      };

      // ── 8. Link / Call event / Contact card (chat.recommended) ─────────────
      if (msgType === ZALO_MSG_TYPES.LINK) {
        const callEvent = parseZaloCallEvent(media.action, media.params, msg.isSelf);
        if (callEvent) {
          console.log(
            `[Zalo→TG] Call (${callEvent.kind}, isSelf=${msg.isSelf}, outgoing=${callEvent.isOutgoing}, video=${callEvent.isVideo}, duration=${callEvent.durationSec ?? 'n/a'}, reason=${callEvent.reason ?? 'n/a'}): action=${media.action ?? ''} params=${typeof media.params === 'string' ? media.params : JSON.stringify(media.params ?? '')}`,
          );
          const callText = formatZaloCallText(callEvent);
          const safeCallText = /[.!?…]$/.test(callText) ? callText : `${callText}.`;
          const body = `<i>${escapeHtml(safeCallText)}</i>`;
          const callHtml = (isGroupIncoming && !callEvent.isOutgoing)
            ? formatGroupMsgHtml(bridgeSenderName, body)
            : body;

          await sendHtmlMessageWithFallback(callHtml, { preferUserBot: callEvent.isOutgoing });
          return;
        }

        const contactCard = parseZaloContactCard(msgType, msg.data.content, media);
        if (contactCard) {
          console.log(`[Zalo→TG] ContactCard (${msgType}): ${JSON.stringify(msg.data.content)}`);
          await deliverContactCard(contactCard);
          return;
        }

        const rawMedia = media as Record<string, unknown>;
        const href = media.href
          || (typeof rawMedia['src']  === 'string' ? rawMedia['src']  : '')
          || (typeof rawMedia['msg']  === 'string' ? rawMedia['msg']  : '')
          || '';
        const title = media.title
          || (typeof rawMedia['desc'] === 'string' ? rawMedia['desc'] : '')
          || href;
        if (!href) {
          if (type === ThreadType.User && title && isZaloFriendSystemNotice(title)) {
            await sendHtmlMessageWithFallback(formatSystemNoticeHtml('🤝', title));
            return;
          }
          console.warn('[ZaloHandler] Link: no URL found in content:', JSON.stringify(rawMedia));
          return;
        }
        const safeTitle = escapeHtml(title);
        const body      = `<a href="${escapeHtml(href)}">${safeTitle}</a>`;
        const linkText  = isGroupIncoming ? `${groupCaption(bridgeSenderName)}\n${body}` : body;
        await sendHtmlMessageWithFallback(linkText, { disableWebPreview: false });
        return;
      }

      // ── 9. Web content (Zalo instant: bank card, mini app, etc.) ──────────
      if (msgType === ZALO_MSG_TYPES.WEBCONTENT) {
        // For bank cards: fetch HTML, parse data, send QR image + caption
        if (media.action === 'zinstant.bankcard' && media.params) {
          try {
            const parsedParams = JSON.parse(media.params) as {
              pcItem?: { data_url?: string };
              item?:   { data_url?: string };
            };
            const dataUrl = parsedParams.pcItem?.data_url ?? parsedParams.item?.data_url;
            if (dataUrl) {
              const htmlResp = await fetch(`${dataUrl}?data=html`);
              const html = await htmlResp.text();
              const info = parseBankCardHtml(html);
              if (info) {
                const qrBuf = await QRCode.toBuffer(info.vietqr, {
                  width: 300, margin: 2,
                  color: { dark: '#000000ff', light: '#ffffffff' },
                });
                let caption = `🏦 <b>Tài khoản ngân hàng</b>`;
                if (info.bankName)      caption += `\nNgân hàng: <b>${escapeHtml(info.bankName)}</b>`;
                if (info.accountNumber) caption += `\nSTK: <code>${escapeHtml(info.accountNumber)}</code>`;
                if (info.holderName)    caption += `\nChủ TK: <b>${escapeHtml(info.holderName)}</b>`;
                const fullCaption = isGroupIncoming
                  ? `${groupCaption(bridgeSenderName)}\n${caption}`
                  : caption;
                const localQrPath = createSharedTempPath('zalo-tg', 'bankcard', '.png');
                try {
                  await writeFile(localQrPath, qrBuf);
                  await sendPhotoWithFallback(localQrPath, fullCaption);
                } finally {
                  await cleanTemp(localQrPath).catch(() => undefined);
                }
                return;
              }
            }
          } catch (err) {
            console.error('[ZaloHandler] bankcard parse error:', err);
          }
        }

        // Generic webcontent fallback
        let label = media.title || '';
        try {
          if (media.params) {
            const p = JSON.parse(media.params) as {
              customMsg?: { msg?: { vi?: string; en?: string } };
            };
            const vi = p.customMsg?.msg?.vi;
            const en = p.customMsg?.msg?.en;
            if (vi && vi.trim()) label = vi.trim();
            else if (en && en.trim()) label = en.trim();
          }
        } catch { /* use fallback */ }
        if (!label) label = '[Nội dung web]';

        const ACTION_ICONS: Record<string, string> = {
          'zinstant.bankcard': '🏦',
          'zinstant.transfer': '💸',
          'zinstant.invoice':  '🧾',
          'zinstant.qr':       '📷',
        };
        const icon = isZaloFriendSystemNotice(label)
          ? '🤝'
          : (ACTION_ICONS[media.action ?? ''] ?? '📋');
        const body = formatSystemNoticeHtml(icon, label);
        const text = isGroupIncoming ? `${groupCaption(bridgeSenderName)}\n${body}` : body;
        await sendHtmlMessageWithFallback(text);
        return;
      }

      // ── 10. Location ───────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.LOCATION) {
        console.log(`[Zalo→TG] Location: ${JSON.stringify(msg.data.content)}`);
        let p: { latitude?: number; longitude?: number; title?: string; locationName?: string; name?: string; address?: string } = {};
        try { p = JSON.parse(media.params ?? '{}'); } catch { /* ignore */ }
        const lat = p.latitude !== undefined ? Number(p.latitude) : undefined;
        const lng = p.longitude !== undefined ? Number(p.longitude) : undefined;
        const rawAddr = (media.description || p.address || '').trim();
        const locTitle = (media.title || p.title || p.locationName || p.name || rawAddr || '').trim();
        const locAddress = (rawAddr && rawAddr !== locTitle ? rawAddr : '')
          || (locTitle && lat !== undefined && lng !== undefined ? `${lat.toFixed(6)}, ${lng.toFixed(6)}` : '');

        if (lat !== undefined && lng !== undefined && Number.isFinite(lat) && Number.isFinite(lng)) {
          // Group incoming locations use a 2-message format sent back-to-back (matching stickers):
          //   1) "<b><i>SenderName</i>:</b>" (carries replyTo quote if any, sent silently)
          //   2) Location / Venue media
          const groupHeaderHtml = isGroupIncoming
            ? groupCaption(bridgeSenderName)
            : undefined;
          const locationMsgBase: TgSendOptions = {
            threadId: topicId,
            ...(tgBase.silent ? { silent: true } : {}),
            ...(!groupHeaderHtml && tgBase.replyTo !== undefined ? { replyTo: tgBase.replyTo } : {}),
          };

          const sent = await sendTg(
            (client, wrapSend) => withTopicSendLock(topicId, async () => {
              if (groupHeaderHtml) {
                await sendHtmlText(client, config.telegram.groupId, groupHeaderHtml, {
                  ...tgBase,
                  silent: true,
                  wrapSend,
                });
              }
              return sendLocationMedia(client, config.telegram.groupId, lat, lng, {
                ...locationMsgBase,
                ...(locTitle && locAddress ? { title: locTitle, address: locAddress } : {}),
                wrapSend,
              });
            }),
            { preferUser: msg.isSelf, threadId: topicId },
          );
          saveTgMapping(sent);
        } else {
          // Fallback: Google Maps link
          const mapsUrl = media.href || '#';
          const body    = `📍 <a href="${escapeHtml(mapsUrl)}">${escapeHtml(locTitle || 'Vị trí')}</a>`;
          const text    = isGroupIncoming ? `${groupCaption(bridgeSenderName)}\n${body}` : body;
          await sendHtmlMessageWithFallback(text);
        }
        return;
      }

      // ── 11. Poll ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.POLL) {
        let pollId: number | undefined;
        let question = '';
        let isAnonymous = false;
        let action = '';
        try {
          const p = JSON.parse(media.params ?? '{}') as {
            pollId?: number;
            question?: string;
            isAnonymous?: boolean;
            action?: string;
          };
          pollId      = p.pollId;
          question    = p.question ?? '';
          isAnonymous = p.isAnonymous ?? false;
          action      = media.action ?? '';
        } catch { /* ignore */ }

        console.log(`[ZaloHandler] Poll event: action="${action}" pollId=${pollId}`);

        if (!pollId) return;

        // Fetch full poll details (options + vote counts)
        let pollDetail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
        try {
          pollDetail = await api.getPollDetail(pollId);
          console.log(`[ZaloHandler] Poll detail: num_vote=${pollDetail?.num_vote} options=`, pollDetail?.options?.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(','));
        } catch (e) {
          console.warn('[ZaloHandler] getPollDetail failed:', e);
        }

        const existingEntry = pollStore.getByPollId(pollId);
        console.log(`[ZaloHandler] Poll existingEntry=${existingEntry ? 'found' : 'NOT found'}`);
        type ZaloPollOption = { option_id: number; content: string; votes: number; voted: boolean; voters: string[] };

        if (action === 'create' && !existingEntry) {
          const options: ZaloPollOption[] = pollDetail?.options ?? [];
          if (options.length < 2) {
            // Can't create TG poll with < 2 options, send as text
            const text = type === ThreadType.Group
              ? `${groupCaption(bridgeSenderName)}\n📊 <b>${escapeHtml(question)}</b>\n<i>Cuộc bình chọn mới (${options.length} lựa chọn)</i>`
              : `📊 <b>${escapeHtml(question)}</b>`;
            const sent = await sendBotText(text, tgBase);
            saveTgMapping(sent);
            return;
          }

          const header = type === ThreadType.Group
            ? `${bridgeSenderName} tạo bình chọn`
            : 'Bình chọn mới';

          const tgPollMsg = await sendPollMedia(
            getBotClient(),
            config.telegram.groupId,
            {
              question,
              answers: options.map(o => o.content),
              isAnonymous,
              multiple: pollDetail?.allow_multi_choices ?? false,
            },
            { ...tgBase, wrapSend: botWrap },
          );

          // Send editable score message below
          const scoreText = buildScoreText(header, pollDetail?.options ?? [], pollDetail?.closed ?? false);
          const tgScoreMsg = await sendBotText(scoreText, { threadId: topicId, silent });

          pollStore.save({
            pollId,
            zaloGroupId:  zaloId,
            tgPollMsgId:  tgPollMsg.id,
            tgPollUUID:   tgPollMsg.media?.type === 'poll' ? tgPollMsg.media.id.toString() : '',
            tgScoreMsgId: tgScoreMsg.id,
            tgThreadId:   topicId,
            options: options.map(o => ({ option_id: o.option_id, content: o.content })),
          });
          saveTgMapping(tgPollMsg);
        } else {
          // ── Vote update (or unknown existing poll after restart) ──────────
          // Small delay so Zalo server has time to record the vote before we fetch
          await new Promise(r => setTimeout(r, 800));
          let updatedDetail = pollDetail;
          try { updatedDetail = await api.getPollDetail(pollId); } catch { /* use existing */ }
          const header = type === ThreadType.Group
            ? `${bridgeSenderName} vừa bình chọn`
            : 'Cập nhật bình chọn';
          const detailOptions = updatedDetail?.options ?? [];
          const scoreText = buildScoreText(
            header,
            detailOptions.length > 0 ? detailOptions : (existingEntry?.options.map(o => ({ ...o, votes: 0, voted: false, voters: [] })) ?? []),
            updatedDetail?.closed ?? false,
          );
          console.log(`[ZaloHandler] Poll ${pollId} score:`, detailOptions.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));

          if (existingEntry) {
            try {
              await tgQueue(() =>
                getBotClient().editMessage({
                  chatId: config.telegram.groupId,
                  message: existingEntry.tgScoreMsgId,
                  text: toMtcuteHtml(scoreText),
                  replyMarkup: updatedDetail?.closed
                    ? undefined
                    : BotKeyboard.inline([[BotKeyboard.callback('🔒 Khoá bình chọn', `lock_poll:${pollId}`)]]),
                }),
              );
              console.log(`[ZaloHandler] Poll ${pollId} score message edited OK`);
            } catch (editErr) {
              console.warn(`[ZaloHandler] Poll ${pollId} edit failed, sending new:`, editErr);
              const newScore = await sendBotText(scoreText, {
                threadId: existingEntry.tgThreadId,
                replyTo: existingEntry.tgPollMsgId,
              });
              pollStore.updateScoreMsg(pollId, newScore.id);
            }
          } else {
            // existingEntry lost (bot restarted) — just send score as standalone message
            const sent = await sendBotText(scoreText, tgBase);
            saveTgMapping(sent);
          }
        }
        return;
      }

      // ── Fallback ───────────────────────────────────────────────────────────
      // Before fallback: detect contact card by content shape (contactUid field)
      // Zalo sends contact cards as msgType 'chat.forward' with contactUid in content
      {
        const contactCard = parseZaloContactCard(msgType, msg.data.content, media);
        if (contactCard) {
          console.log(`[Zalo→TG] ContactCard (${msgType}): ${JSON.stringify(msg.data.content)}`);
          await deliverContactCard(contactCard);
          return;
        }
      }

      // ── 13. E-card (birthday / event notification) ────────────────────────
      if (msgType === ZALO_MSG_TYPES.ECARD) {
        let ecardTitle   = media.title ?? '';
        const ecardDesc  = media.description ?? '';
        let ecardNotify  = '';
        try {
          const p = JSON.parse(media.params ?? '{}') as { notifyTxt?: string };
          ecardNotify = p.notifyTxt ?? '';
        } catch { /* ignore */ }

        // Zalo truncates reminder e-cards; read the full text from the reminder board.
        const reminderRef = parseEcardReminderRef(media.params);
        if (reminderRef) {
          try {
            const fullTitle = await fetchEcardReminderTitle(api, reminderRef, zaloId);
            if (fullTitle) {
              const emoji = ecardTitle.match(/^\p{Extended_Pictographic}️?\s*/u)?.[0] ?? '';
              ecardTitle  = `${emoji}${fullTitle}`;
              ecardNotify = '';
            }
          } catch (err) {
            console.warn('[Zalo] Could not read full reminder text:', err);
          }
        }

        const lines: string[] = [];
        if (isGroupIncoming) lines.push(groupCaption(bridgeSenderName));
        if (type === ThreadType.User && isZaloFriendSystemNotice(ecardTitle)) {
          lines.push(formatSystemNoticeHtml('🤝', ecardTitle));
          if (ecardDesc && ecardDesc !== ecardTitle) lines.push(`<i>${escapeHtml(ecardDesc)}</i>`);
        } else {
          lines.push(`🎂 <b>${escapeHtml(ecardTitle)}</b>`);
          if (ecardDesc && ecardDesc !== ecardTitle) lines.push(escapeHtml(ecardDesc));
          if (ecardNotify) lines.push(`<i>${escapeHtml(ecardNotify)}</i>`);
        }
        const ecardCaption = lines.join('\n');

        // Telegram photo captions stop at 1024 characters; longer reminders go out as text.
        const imgUrl = ecardCaption.replace(/<[^>]+>/g, '').length <= TG_CAPTION_LIMIT ? media.href : undefined;
        if (imgUrl) {
          let localPath: string | undefined;
          try {
            localPath = await downloadToTemp(imgUrl, `ecard_${Date.now()}.png`);
            await sendPhotoWithFallback(localPath, ecardCaption);
            return;
          } catch {
            // fallback to text below
          } finally {
            if (localPath) await cleanTemp(localPath).catch(() => undefined);
          }
        }
        await sendHtmlMessageWithFallback(ecardCaption);
        return;
      }

      // ── 14. Admin xoá tin nhắn (chat.delete) ──────────────────────────────
      if (msgType === 'chat.delete') {
        // content là mảng JSON: [{type,actionType,uidFrom,uidTo,clientDelMsgId,globalDelMsgId,destId}]
        let deletedItems: Array<{
          uidFrom?: string;
          clientDelMsgId?: string | number;
          globalDelMsgId?: string | number;
          destId?: string | number;
        }> = [];
        try {
          const raw = msg.data.content;
          if (typeof raw === 'string') {
            deletedItems = JSON.parse(raw) as typeof deletedItems;
          } else if (Array.isArray(raw)) {
            deletedItems = raw as typeof deletedItems;
          }
        } catch { /* ignore parse error */ }

        if (deletedItems.length === 0) return;

        // Resolve tên admin đã xoá (uidFrom của event, không phải của tin bị xoá)
        const delActorUid = msg.data.uidFrom;
        const delActorName = await resolveUserDisplayName(api, delActorUid, 'Admin');

        for (const item of deletedItems) {
          const candidateIds = extractAdminDeleteTargetMsgIds(item, type, zaloId);
          if (candidateIds.length === 0) continue;

          const tgMsgId = findMappedTgMsgId(candidateIds);
          if (tgMsgId === undefined) {
            if (isAnyInFlightUpload(candidateIds)) {
              pendingAdminDeleteStore.stash({
                zaloMsgIds: candidateIds,
                zaloId,
                threadType: type,
                topicId,
                actorName: delActorName,
                silent,
              });
              console.log(
                `[ZaloHandler] chat.delete: target in-flight — stashed for deferred delivery (${candidateIds.join(',')})`,
              );
              continue;
            }

            // Tin nhắn bị xoá chưa từng được bridge (gửi trước khi bridge start,
            // hoặc từ thiết bị khác) — gửi thông báo chung vào topic, không reply.
            console.log(
              `[ZaloHandler] chat.delete: no TG mapping — ids=${candidateIds.join(',')}`,
              JSON.stringify(item),
            );
            await sendAdminDeleteNotice(delActorName, topicId, silent);
            continue;
          }

          await sendAdminDeleteNotice(delActorName, topicId, silent, tgMsgId, delActorUid);
        }
        return;
      }

      console.log(`[ZaloHandler] Unhandled msgType="${msgType}" content:`, JSON.stringify(msg.data.content));
      const fallbackBody = `<i>📄 [${escapeHtml(msgType)}].</i>`;
      const fallback = isGroupIncoming
        ? `${groupCaption(bridgeSenderName)}\n${fallbackBody}`
        : fallbackBody;
      await sendHtmlMessageWithFallback(fallback);
    } catch (err) {
      // If the TG topic was deleted, clear the stale mapping so the next message
      // from this conversation will trigger topic recreation automatically.
      if (isTopicDeletedError(err)) {
        const staleTopicId = store.getTopicByZalo(msg.threadId, msg.type as 0 | 1);
        if (staleTopicId !== undefined) {
          console.warn(`[Zalo→TG] Topic ${staleTopicId} was deleted — removing stale mapping for ${msg.threadId}`);
          store.remove(staleTopicId);
        }
      } else if (isDownloadError(err)) {
        // Media download exhausted all retries (ETIMEDOUT, ECONNRESET, etc.).
        // Notify the user so the message isn't silently dropped.
        console.warn('[ZaloHandler] Media download failed after retries:', (err as Error)?.message ?? err);
        const staleTopicId = store.getTopicByZalo(msg.threadId, msg.type as 0 | 1);
        if (staleTopicId !== undefined) {
          await sendBotText(
            '<i>⚠️ Không thể tải media từ Zalo (lỗi mạng tạm thời). Vui lòng yêu cầu người gửi chia sẻ lại.</i>',
            { threadId: staleTopicId },
          ).catch(notifyErr => console.error('[ZaloHandler] Failed to send media-download-failure notice:', notifyErr));
        }
      } else {
        console.error('[ZaloHandler] Error:', err);
      }
    } finally {
      if (trackedUploadIds.length > 0) {
        releaseInFlightAndFlushPendingDeletes(trackedUploadIds);
      }
    }
  };
  _activeMessageHandler = handleZaloMessage;
  api.listener.on('message', message => { void handleZaloMessage(message as unknown as ZaloMessage); });

  // Catch-up stream from zca-js after reconnect.
  // Replays recent messages through the same main handler to refill bridges.
  api.listener.on('old_messages', (messages: ZaloMessage[], oldType: ThreadType) => {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const req = _pendingHistoryRequest;
    if (req && req.api === api && oldType === ThreadType.Group) {
      req.pages += 1;
      for (const msg of messages) {
        if (String(msg.threadId) !== req.groupId) continue;
        const id = String(msg.data?.msgId ?? `${msg.data?.ts}:${req.messages.length}`);
        if (req.seen.has(id)) continue;
        req.seen.add(id);
        req.messages.push(msg);
      }
      if (req.messages.length >= req.count || req.pages >= 5) {
        finishHistoryRequest(req);
      } else {
        const oldest = [...messages]
          .sort((a, b) => Number(a?.data?.ts ?? 0) - Number(b?.data?.ts ?? 0))[0];
        const lastMsgId = oldest?.data?.msgId ? String(oldest.data.msgId) : null;
        if (lastMsgId) api.listener.requestOldMessages(ThreadType.Group, lastMsgId);
        else finishHistoryRequest(req);
      }
      return;
    }
    const sorted = [...messages].sort((a, b) => Number(a?.data?.ts ?? 0) - Number(b?.data?.ts ?? 0));
    console.log(`[Zalo→TG] Catch-up old_messages: replay ${sorted.length} item(s)`);
    for (const oldMsg of sorted) {
      void handleZaloMessage(oldMsg);
    }
  });

  // ── Undo (thu hồi tin nhắn) ────────────────────────────────────────────────
  api.listener.on('undo', (undo: unknown) => {
    void handleZaloUndo(undo);
  });

  // ── Reaction (cảm xúc) ─────────────────────────────────────────────────────
  const REACTION_EMOJI: Record<string, string> = {
    '/-heart':   '❤️',
    '/-strong':  '👍',
    ':>':        '😄',
    ':o':        '😮',
    ':-((':      '😢',
    ':-h':       '😡',
    ':-*':       '😘',
    ":')":       '😂',
    '/-shit':    '💩',
    '/-rose':    '🌹',
    '/-break':   '💔',
    '/-weak':    '👎',
    ';xx':       '🥰',
    ';-/':       '😕',
    ';-)':       '😉',
    '/-fade':    '✨',
    '/-ok':      '👌',
    '/-v':       '✌️',
    '/-thanks':  '🙏',
    '/-punch':   '👊',
    '/-no':      '🙅',
    '/-loveu':   '🤟',
    '--b':       '😞',
    ':((': '😭',
    'x-)':       '😎',
    '_()_':      '🙏',
    '/-bd':      '🎂',
    '/-bome':    '💣',
    '/-beer':    '🍺',
    '/-li':      '☀️',
    '/-share':   '🔁',
    '/-bad':     '😤',
    '':          '❌',  // remove reaction
  };

  // Map a Zalo reaction icon → the closest emoji Telegram actually allows as a
  // *reaction* (Telegram restricts reactions to a fixed set, narrower than
  // arbitrary emoji). Icons without an entry here can't be shown as a native
  // Telegram reaction and fall back to the summary-reply method.
  const ZALO_TO_TG_REACTION: Record<string, string> = {
    '/-heart':  '❤',  // HEART
    '/-strong': '👍',  // LIKE
    ':>':       '😁',  // HAHA
    ':o':       '🤯',  // WOW
    ':-((':     '😢',  // CRY
    ':((':      '😭',  // VERY_SAD
    '--b':      '😢',  // SAD
    ':-h':      '😡',  // ANGRY
    ':-*':      '😘',  // KISS
    ';xx':      '🥰',  // LOVE
    ":')":      '🤣',  // TEARS_OF_JOY
    '/-shit':   '💩',  // SHIT
    '/-break':  '💔',  // BROKEN_HEART
    '/-weak':   '👎',  // DISLIKE
    ';-/':      '🤔',  // CONFUSED
    '/-ok':     '👌',  // OK
    '_()_':     '🙏',  // PRAY
    '/-thanks': '🙏',  // THANKS
    '/-bd':     '🎉',  // BIRTHDAY
    'x-)':      '😎',  // (cool)
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('reaction', async (reaction: any) => {
    try {
      const data = reaction?.data;
      const rIcon: string = data?.content?.rIcon ?? '';
      const isRemove = !rIcon;
      const emoji = REACTION_EMOJI[rIcon] ?? rIcon;

      const targetMsgIds = extractReactionTargetMsgIds(data);
      if (targetMsgIds.length === 0) return;

      const zaloId = String(reaction?.threadId ?? data?.idTo ?? "");
      if (!zaloId) return;

      const ownUid = String(api.getOwnId?.() ?? '').trim();
      const actorUid = typeof data?.uidFrom === 'string' ? data.uidFrom.trim() : '';
      const isSelfReaction = Boolean(reaction?.isSelf) || Boolean(ownUid && actorUid && actorUid === ownUid);
      const rawName = typeof data?.dName === 'string' ? data.dName.trim() : '';
      // Server-generated id unique per reaction action: repeated identical taps
      // (same person dropping ❤️ several times) are counted, while re-emits of
      // the same action are still deduped (issue #65).
      const actionId = typeof data?.actionId === 'string' ? data.actionId.trim() : undefined;

      if (reactionEventDedupeStore.isDuplicateZaloInbound({
        zaloId,
        targetMsgIds,
        icon: rIcon,
        actorUid: actorUid || undefined,
        actorName: rawName || undefined,
        actionId,
      })) {
        console.log(`[ZaloHandler] Reaction: skip duplicate event ${zaloId}/${targetMsgIds.join('|')}/${rIcon} action=${actionId ?? '-'}`);
        return;
      }

      if (isSelfReaction && targetMsgIds.some(msgId => reactionEchoStore.consume(zaloId, msgId, rIcon))) {
        console.log(`[ZaloHandler] Reaction: skip bridge echo for ${zaloId}/${targetMsgIds.join('|')}/${rIcon}`);
        return;
      }

      let tgMsgId: number | undefined;
      for (const msgId of targetMsgIds) {
        tgMsgId = msgStore.getTgMsgId(msgId) ?? sentMsgStore.getByZaloMsgId(msgId);
        if (tgMsgId !== undefined) break;
      }
      if (tgMsgId === undefined) {
        console.log(`[ZaloHandler] Reaction: no TG mapping for target=${targetMsgIds.join('|')}`);
        return;
      }

      const type   = (reaction?.isGroup ? 1 : 0) as 0 | 1;
      const topicId = store.getTopicByZalo(zaloId, type);
      if (topicId === undefined) return;

      // Skip threads explicitly excluded via ZALO_EXCLUDE_THREADS (issue #61)
      if (config.zalo.excludeThreads[`${type}:${zaloId}`]) {
        console.log(`[ZaloHandler] Reaction: skip excluded thread ${zaloId}`);
        return;
      }

      // Native Telegram reactions apply only to 1-1 DMs (`type === 0` when
      // `dmNativeReaction` is enabled): User-bot for self, Bot for peer.
      // In Group chats (`type === 1`) ALL reactions—including self—use the
      // aggregated summary reply message (`❤️ ×3 Xumi  ❤️ ×5 Ngọc Hiếu`), and
      // removals (`rIcon === ''`) update or delete that summary message.
      const plan = resolveNativeTelegramReactionPlan({
        threadType: type,
        isSelfReaction,
        rIcon,
        tgReaction: ZALO_TO_TG_REACTION[rIcon],
        dmNativeReaction: config.zalo.dmNativeReaction,
        userClientReady: isUserClientReady(),
      });

      if (plan.action === 'send') {
        const client = plan.actor === 'user' ? getUserClient() : getBotClient();
        if (client) {
          const echoEmoji = plan.emoji ?? '';
          if (plan.actor === 'user') {
            tgReactionEchoStore.mark(config.telegram.groupId, tgMsgId, echoEmoji);
          }
          try {
            await tgQueue(() =>
              client.sendReaction({
                chatId: config.telegram.groupId,
                message: tgMsgId,
                emoji: plan.emoji,
              }),
            );
            return; // shown/cleared natively on the message — no reply message
          } catch (err) {
            if (plan.actor === 'user') {
              tgReactionEchoStore.cancel(config.telegram.groupId, tgMsgId, echoEmoji);
            }
            const m = err instanceof Error ? err.message : String(err);
            if (isRemove) {
              console.warn(`[ZaloHandler] Native reaction removal (${plan.actor}) failed: ${m}`);
              return;
            }
            console.warn(`[ZaloHandler] Native reaction "${plan.emoji}" (${plan.actor}) rejected, using summary reply: ${m}`);
            // fall through to the named summary reply
          }
        } else if (isRemove) {
          return;
        }
      }

      const actorName = await resolveUserDisplayName(
        api,
        actorUid || undefined,
        rawName || (isSelfReaction ? 'Bạn' : 'ai đó'),
        type === 1 ? zaloId : undefined,
      );

      // Aggregate reactions: update or remove actor, then debounce send/edit/delete
      const entry = isRemove
        ? reactionSummaryStore.removeActor(tgMsgId, actorName, actorUid || undefined)
        : reactionSummaryStore.upsert(tgMsgId, emoji, actorName, actorUid || undefined);
      if (!entry) return;

      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
      entry.debounceTimer = setTimeout(async () => {
        entry.debounceTimer = null;
        const text = reactionSummaryStore.buildText(entry);
        if (!text) {
          // All reactions cleared on Zalo → delete existing Telegram summary reply if any
          if (entry.summaryTgMsgId !== null) {
            const msgToDelete = entry.summaryTgMsgId;
            reactionSummaryStore.clear(tgMsgId);
            await tgQueue(() =>
              getBotClient().deleteMessagesById(config.telegram.groupId, [msgToDelete]),
            ).catch((delErr) => {
              console.warn('[ZaloHandler] Failed to delete empty reaction summary:', delErr);
            });
          } else {
            reactionSummaryStore.clear(tgMsgId);
          }
          return;
        }
        // Skip if text hasn't changed (same person reacting fires multiple events)
        if (text === entry.lastSentText) return;
        try {
          if (entry.summaryTgMsgId === null) {
            // First reaction: send a new reply message
            const sent = await sendBotText(text, { threadId: topicId, replyTo: tgMsgId });
            if (!reactionSummaryStore.buildText(entry)) {
              reactionSummaryStore.clear(tgMsgId);
              await tgQueue(() =>
                getBotClient().deleteMessagesById(config.telegram.groupId, [sent.id]),
              ).catch(() => undefined);
              return;
            }
            reactionSummaryStore.setSummaryMsgId(tgMsgId, sent.id);
            entry.lastSentText = text;
          } else {
            // Subsequent reactions: edit the existing summary message
            await tgQueue(() =>
              getBotClient().editMessage({
                chatId: config.telegram.groupId,
                message: entry.summaryTgMsgId!,
                text: toMtcuteHtml(text),
              }),
            );
            entry.lastSentText = text;
          }
        } catch (editErr) {
          const msg = editErr instanceof Error ? editErr.message : String(editErr);
          if (!/message_not_modified|message is not modified/i.test(msg)) {
            console.warn('[ZaloHandler] Reaction summary update failed:', editErr);
          }
        }
      }, 600);
    } catch (err) {
      console.error('[ZaloHandler] Reaction error:', err);
    }
  });

  // Catch-up stream from zca-js after reconnect.
  // Replays reaction history through the same reaction pipeline + dedupe.
  api.listener.on('old_reactions', (reactions: any[], isGroup: boolean) => {
    if (!Array.isArray(reactions) || reactions.length === 0) return;
    console.log(`[Zalo→TG] Catch-up old_reactions: replay ${reactions.length} item(s), isGroup=${isGroup}`);
    for (const reaction of reactions) {
      if (reaction && reaction.isGroup === undefined) reaction.isGroup = isGroup;
      api.listener.emit('reaction', reaction);
    }
  });

  // ── Group events (vào/rời nhóm) ────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('group_event', async (event: any) => {
    try {
      const type    = event?.type as string | undefined;
      const data    = event?.data;
      const groupId = String(event?.threadId ?? data?.groupId ?? '');
      if (!groupId) return;

      // ── Join request: someone wants to join the group ─────────────────────
      if (type === 'join_request') {
        const uids: string[] = data?.uids ?? [];
        if (!uids.length) return;

        // Check admin status — must call web API (adminIds not in AppGroupData)
        let adminIds: string[] = [];
        let creatorId = '';
        try {
          const fullInfo = await api.getGroupInfo(groupId) as {
            gridInfoMap?: Record<string, { adminIds?: string[]; creatorId?: string }>;
          };
          const gInfo = fullInfo?.gridInfoMap?.[groupId];
          adminIds = gInfo?.adminIds ?? [];
          creatorId = gInfo?.creatorId ?? '';
        } catch { /* ignore */ }

        const ownUid = String(api.getOwnId?.() ?? '');
        const isAdmin = ownUid && (adminIds.includes(ownUid) || creatorId === ownUid);
        if (!isAdmin) {
          console.log(`[ZaloHandler] join_request group=${groupId}: bot is not admin, skip`);
          return;
        }

        const topicId = store.getTopicByZalo(groupId, 1 /* Group */);
        if (topicId === undefined) return;

        const totalPending: number = data?.totalPending ?? uids.length;

        for (const uid of uids) {
          let displayName = uid;
          try {
            const resp = await api.getUserInfo(uid) as {
              changed_profiles?:   Record<string, { displayName?: string; zaloName?: string }>;
              unchanged_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
            };
            const uidKey = uid.includes('_') ? uid : `${uid}_0`;
            const profile =
              resp?.changed_profiles?.[uidKey]   ?? resp?.changed_profiles?.[uid]   ??
              resp?.unchanged_profiles?.[uidKey] ?? resp?.unchanged_profiles?.[uid];
            displayName = profile?.displayName?.trim() || profile?.zaloName?.trim() || uid;
          } catch { /* ignore */ }

          const text = `<i>🔔 <b>${escapeHtml(displayName)}</b> (<code>${escapeHtml(uid)}</code>) muốn tham gia nhóm.\n\nTổng đang chờ duyệt: ${totalPending}.</i>`;
          await sendBotText(text, {
            threadId: topicId,
            replyMarkup: BotKeyboard.inline([[
              BotKeyboard.callback('✅ Duyệt', `gm:approve:${groupId}:${uid}`),
              BotKeyboard.callback('❌ Từ chối', `gm:reject:${groupId}:${uid}`),
            ]]),
          });
        }
        console.log(`[ZaloHandler] join_request group=${groupId} uids=${uids.join(',')} (admin=${ownUid})`);
        return;
      }

      // ── Poll vote: UPDATE_BOARD with BoardType.Poll ────────────────────────
      if (type === 'update_board' || type === 'remove_board') {
        // groupTopic.params is a JSON string containing poll info
        const rawParams = data?.groupTopic?.params ?? data?.topic?.params ?? '';
        let params: { boardType?: number; pollId?: number } = {};
        try { params = JSON.parse(rawParams); } catch { /* ignore */ }
        // BoardType.Poll = 3
        if (params.boardType === 3 && params.pollId) {
          const pollId = params.pollId;
          console.log(`[ZaloHandler] group_event update_board pollId=${pollId}`);
          const entry = pollStore.getByPollId(pollId);
          if (entry) {
            await new Promise(r => setTimeout(r, 600));
            let detail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
            try { detail = await api.getPollDetail(pollId); } catch { /* ignore */ }
            if (detail?.options) {
              const actorName = data?.updateMembers?.[0]?.dName ?? data?.creatorId ?? '';
              const header = actorName ? `${actorName} vừa bình chọn` : 'Cập nhật bình chọn';
              const scoreText = buildScoreText(header, detail.options, detail.closed ?? false);
              console.log(`[ZaloHandler] Poll ${pollId} update:`, detail.options.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));
              const lockMarkup = detail.closed
                ? undefined
                : BotKeyboard.inline([[BotKeyboard.callback('🔒 Khoá bình chọn', `lock_poll:${pollId}`)]]);
              try {
                await tgQueue(() =>
                  getBotClient().editMessage({
                    chatId: config.telegram.groupId,
                    message: entry.tgScoreMsgId,
                    text: toMtcuteHtml(scoreText),
                    replyMarkup: lockMarkup,
                  }),
                );
              } catch {
                const newScore = await sendBotText(scoreText, {
                  threadId: entry.tgThreadId,
                  replyTo: entry.tgPollMsgId,
                  replyMarkup: lockMarkup,
                });
                pollStore.updateScoreMsg(pollId, newScore.id);
              }
            }
          } else {
            console.log(`[ZaloHandler] update_board pollId=${pollId} not in pollStore (no TG mapping)`);
          }
        }
        return;
      }

      // ── Group name change: update TG topic name ────────────────────────────────────────
      // Zalo sends act="update" (type="update") when group is renamed, with groupName in data.
      // act="update_setting" is kept as fallback.
      if (type === 'update' || type === 'update_setting') {
        const newName: string = (
          (data?.groupName as string | undefined) ??
          (data?.name     as string | undefined) ??
          ''
        ).trim();
        if (newName) {
          groupsCache.upsert({ groupId, name: newName });
          const tId = store.getTopicByZalo(groupId, 1);
          if (tId !== undefined) {
            await tgQueue(() =>
              getBotClient().editForumTopic({
                chatId: config.telegram.groupId,
                topicId: tId,
                title: topicName(newName, 1),
              }),
            ).catch(() => undefined);
            const existing = store.getEntryByTopic(tId);
            if (existing) store.set({ ...existing, name: newName });
            _groupInfoCache.delete(groupId);
            console.log(`[ZaloHandler] GroupEvent ${type}: group ${groupId} renamed to "${newName}"`);
          }
        }
        return;
      }

      // Only notify for join/leave/remove — skip other setting changes, pins, etc.
      const NOTIFY_TYPES = new Set(['join', 'leave', 'remove_member', 'block_member']);
      if (!type || !NOTIFY_TYPES.has(type)) return;

      const members: Array<{ id?: string; dName?: string }> = Array.isArray(data?.updateMembers) ? data.updateMembers : [];
      const ownUid = String(api.getOwnId?.() ?? '');
      const creatorId = String(data?.creatorId ?? '');
      const sourceId = String(data?.sourceId ?? '');
      const involvesCreator = Boolean(creatorId && members.some((m) => String(m.id ?? '') === creatorId));
      const creatorIsSource = Boolean(creatorId && sourceId && sourceId === creatorId);
      const isDispersed = type === 'leave' && (involvesCreator || creatorIsSource)
        ? await isGroupDispersedOnZalo(api, groupId)
        : false;

      const topicId = store.getTopicByZalo(groupId, 1 /* Group */);
      const wasAlreadyLeft = topicId !== undefined && store.getEntryByTopic(topicId)?.left === true;

      const plan = classifyGroupMembershipEvent({
        type: type as GroupMembershipActionType,
        members,
        ownUid,
        isDispersed,
        wasAlreadyLeft,
      });

      if (type === 'join') {
        for (const m of members) {
          if (m.id && m.dName?.trim()) userCache.saveForGroup(String(m.id), m.dName.trim(), groupId);
        }
      }

      if (plan.groupsCacheAction === 'upsertFromInfo') {
        const info = await api.getGroupInfo(groupId).catch(() => null) as {
          gridInfoMap?: Record<string, { name?: string; totalMember?: number }>;
        } | null;
        upsertGroupFromInfo(groupId, info?.gridInfoMap?.[groupId]);
      } else if (plan.groupsCacheAction === 'remove') {
        groupsCache.remove(groupId);
      } else {
        const cached = groupsCache.get(groupId);
        if (cached) {
          const delta = plan.groupsCacheAction === 'increment' ? members.length : -members.length;
          groupsCache.upsert({ groupId, totalMember: Math.max(0, cached.totalMember + delta) });
        }
      }

      if (topicId === undefined) return;

      if (plan.storeAction === 'remove') {
        store.remove(topicId);
      } else if (plan.storeAction === 'setLeft') {
        store.setLeft(topicId, true);
      } else if (plan.storeAction === 'clearLeft') {
        store.setLeft(topicId, false);
      }

      if (plan.notifHtml) {
        await sendBotText(plan.notifHtml, { threadId: topicId });
      }
      console.log(`[ZaloHandler] GroupEvent type=${type} group=${groupId}${isDispersed ? ' (dispersed)' : ''}`);
    } catch (err) {
      console.error('[ZaloHandler] GroupEvent error:', err);
    }
  });

  // ── Friend events (lời mời kết bạn, chấp nhận, hủy kết bạn) ─────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('friend_event', async (evt: any) => {
    try {
      // Keep friendsCache in sync immediately when friends are added/removed
      if (evt.type === FriendEventType.ADD) {
        const uid = String(evt.data || evt.threadId || '').trim();
        if (uid) {
          let displayName = userCache.getName(uid) || uid;
          try {
            const resp = await api.getUserInfo(uid) as {
              changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
              unchanged_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
            };
            const uidKey = uid.includes('_') ? uid : `${uid}_0`;
            const profile =
              resp?.changed_profiles?.[uidKey] ??
              resp?.changed_profiles?.[uid] ??
              resp?.unchanged_profiles?.[uidKey] ??
              resp?.unchanged_profiles?.[uid];
            displayName = profile?.displayName?.trim() || profile?.zaloName?.trim() || displayName;
          } catch { /* fallback to cached name */ }
          friendsCache.upsert({ userId: uid, displayName });
          if (displayName !== uid) userCache.save(uid, displayName);
          console.log(`[ZaloHandler] FriendEvent ADD synced friend ${uid} (${displayName})`);
        }
        return;
      }

      if (evt.type === FriendEventType.REMOVE) {
        const uid = String(evt.data || evt.threadId || '').trim();
        if (uid) {
          friendsCache.remove(uid);
          console.log(`[ZaloHandler] FriendEvent REMOVE removed friend ${uid}`);
        }
        return;
      }

      // Only care about incoming friend request (someone requesting to be our friend)
      if (evt.type !== FriendEventType.REQUEST) return;
      // isSelf = we sent the request, skip
      if (evt.isSelf) return;

      const data = evt.data as { fromUid: string; toUid: string; message: string };
      const fromUid = data?.fromUid;
      if (!fromUid) return;

      // Resolve display name via getUserInfo (API returns key as "uid_0")
      let displayName = fromUid;
      try {
        const resp = await api.getUserInfo(fromUid) as {
          changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
          unchanged_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
        };
        const uidKey = fromUid.includes('_') ? fromUid : `${fromUid}_0`;
        const profile =
          resp?.changed_profiles?.[uidKey] ??
          resp?.changed_profiles?.[fromUid] ??
          resp?.unchanged_profiles?.[uidKey] ??
          resp?.unchanged_profiles?.[fromUid];
        displayName = profile?.displayName?.trim() || profile?.zaloName?.trim() || fromUid;
      } catch { /* use uid as fallback */ }

      const msgText = data?.message?.trim();

      await sendBotText(
        `<i>👤 <b>${escapeHtml(displayName)}</b> muốn kết bạn với bạn qua Zalo!${msgText ? `\n💬 "${escapeHtml(msgText)}"` : ''}</i>`,
        {
          replyMarkup: BotKeyboard.inline([[
            BotKeyboard.callback('✅ Chấp nhận', `fr:accept:${fromUid}`),
            BotKeyboard.callback('❌ Từ chối', `fr:reject:${fromUid}`),
          ]]),
        },
      );
      console.log(`[ZaloHandler] FriendEvent REQUEST from ${fromUid} (${displayName})`);
    } catch (err) {
      console.error('[ZaloHandler] FriendEvent error:', err);
    }
  });

  // ── Typing indicator (đang soạn tin) ───────────────────────────────────────
  // Zalo fires `typing` repeatedly (every ~1s) while someone is composing.
  // We mirror it into the matching Telegram topic via sendChatAction, whose
  // "typing" status auto-clears after ~5s — so we only need to refresh it
  // occasionally. Throttle per-thread to avoid hammering the Telegram API.
  //
  // Direction is Zalo→Telegram only: this handler never sends anything back to
  // Zalo, so it adds zero outbound traffic and no account-ban risk.
  const TYPING_THROTTLE_MS = 4000;
  const lastTypingForwardedAt = new Map<string, number>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('typing', async (typing: any) => {
    try {
      const zaloId = String(typing?.threadId ?? typing?.data?.gid ?? typing?.data?.uid ?? '');
      if (!zaloId) return;

      const type = (typing?.type === ThreadType.Group || typing?.data?.gid) ? 1 : 0;
      const topicId = store.getTopicByZalo(zaloId, type as 0 | 1);
      if (topicId === undefined) return; // only surface typing for known conversations

      const now = Date.now();
      if (now - (lastTypingForwardedAt.get(zaloId) ?? 0) < TYPING_THROTTLE_MS) return;
      lastTypingForwardedAt.set(zaloId, now);

      await tgQueue(() =>
        getBotClient().sendTyping(config.telegram.groupId, 'typing', { threadId: topicId }),
      );
    } catch (err) {
      console.warn('[ZaloHandler] Typing error:', err);
    }
  });

  // ── Seen indicator (đã xem) ────────────────────────────────────────────────
  // When the other side reads a message we sent from Telegram, Zalo emits
  // `seen_messages`. We mark the corresponding Telegram message with a 👀
  // reaction so the user can tell their message was read — mirroring Zalo's
  // "Đã xem". Each Telegram message is marked at most once.
  //
  // Direction is Zalo→Telegram only (read-only on the Zalo side).
  const SEEN_DEDUPE_MAX = 2000;
  const seenMarkedTgMsgIds = new Set<number>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('seen_messages', async (messages: any[]) => {
    if (!Array.isArray(messages) || messages.length === 0) return;
    for (const m of messages) {
      try {
        const data = m?.data ?? {};
        // Resolve the Zalo message id the peer just read, then map it back to
        // the Telegram message that originated it.
        const candidates = [data.msgId, data.realMsgId]
          .map((id: unknown) => (id === undefined || id === null ? '' : String(id).trim()))
          .filter((id: string) => id && id !== '0');

        let tgMsgId: number | undefined;
        for (const id of candidates) {
          tgMsgId = sentMsgStore.getByZaloMsgId(id) ?? msgStore.getTgMsgId(id);
          if (tgMsgId !== undefined) break;
        }
        if (tgMsgId === undefined || seenMarkedTgMsgIds.has(tgMsgId)) continue;

        // Bound the dedupe set so it can't grow without limit.
        if (seenMarkedTgMsgIds.size >= SEEN_DEDUPE_MAX) {
          seenMarkedTgMsgIds.clear();
        }
        seenMarkedTgMsgIds.add(tgMsgId);

        await tgQueue(() =>
          getBotClient().sendReaction({
            chatId: config.telegram.groupId,
            message: tgMsgId,
            emoji: '👀',
          }),
        );
      } catch (err) {
        console.warn('[ZaloHandler] Seen error:', err);
      }
    }
  });

  // ── Đồng bộ mute 2 chiều: Telegram → Zalo (realtime) ───────────────────────
  setTelegramTopicMuteChangeHandler(async ({ topicId, isMuted, muteUntil }) => {
    const entry = store.getEntryByTopic(topicId);
    if (!entry) return;

    const spec = telegramMuteToZaloSpec(isMuted, muteUntil);
    const threadType = entry.type === 1 ? ThreadType.Group : ThreadType.User;
    try {
      await zaloApiWithRetry(api).setMute(
        {
          action: spec.action === 'mute' ? MuteAction.MUTE : MuteAction.UNMUTE,
          duration: spec.action === 'mute' ? spec.duration : MuteDuration.FOREVER,
        },
        entry.zaloId,
        threadType,
      );
      // Cập nhật trạng thái mới vào cache mute Zalo và làm mới ở lần đọc kế tiếp
      _zaloMuteCache.invalidate({ threadId: entry.zaloId, type: entry.type }, isMuted ? muteUntil : 0);
      const label = spec.action === 'unmute'
        ? 'UNMUTED'
        : (spec.duration === -1 ? 'MUTED (forever)' : `MUTED (${spec.duration}s)`);
      console.log(`[TG→Zalo] Đồng bộ mute topic ${topicId} (${entry.name}): ${label}`);
    } catch (err) {
      console.warn(`[TG→Zalo] Lỗi đồng bộ mute topic ${topicId} (${entry.name}):`, err);
    }
  });

  // ── Đồng bộ mute lúc khởi động / reconnect: 1 chiều Zalo → Telegram ────────
  const runStartupMuteSync = async () => {
    if (!config.zalo.muteSilentMirror || !isUserClientReady()) return;
    const entries = store.all().filter(e => !e.left);
    if (entries.length === 0) return;

    let zaloMutes: { groups: Map<string, number>; peers: Map<string, number> };
    try {
      zaloMutes = await _zaloMuteCache.refresh(() => fetchMutedZaloState(api));
    } catch {
      console.warn('[MuteSync] Không thể đọc trạng thái mute Zalo lúc khởi động, bỏ qua.');
      return;
    }

    const tgMutes = await fetchTelegramTopicMuteStates(entries.map(e => e.topicId));
    let syncedCount = 0;

    for (const entry of entries) {
      if (!tgMutes.has(entry.topicId)) continue;
      const targetMuteUntil = entry.type === 1
        ? (zaloMutes.groups.get(entry.zaloId) ?? 0)
        : (zaloMutes.peers.get(entry.zaloId) ?? 0);

      const changed = await syncTelegramTopicMute(entry.topicId, targetMuteUntil);
      if (changed) {
        syncedCount++;
        await new Promise(r => setTimeout(r, 150));
      }
    }

    if (syncedCount > 0) {
      console.log(`[MuteSync] Đã đồng bộ mute ${syncedCount}/${tgMutes.size} topic từ Zalo sang Telegram lúc khởi động.`);
    }
  };

  void runStartupMuteSync();
  void initTopicsBackupAndRestore(api, () => { void runStartupMuteSync(); });
}