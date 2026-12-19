import { ThreadType } from 'zca-js';
import {
  aliasCache,
  friendsCache,
  groupsCache,
  store,
  userCache,
  type ZaloGroup,
} from '../store.js';
import { terminal } from '../utils/terminal.js';
import type { ZaloAPI } from './types.js';

export const DIRECTORY_BOOT_DELAY_MS = 5_000;
export const DIRECTORY_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const GROUP_INFO_BATCH_SIZE = 20;
const GROUP_INFO_BATCH_DELAY_MS = 400;

let _friendsSync: Promise<void> | null = null;
let _groupsSync: Promise<{ total: number; fetched: number; prunedTopics: number }> | null = null;
let _directorySync: Promise<void> | null = null;

let _bootSyncTimer: ReturnType<typeof setTimeout> | null = null;
let _periodicSyncTimer: ReturnType<typeof setInterval> | null = null;

export interface GroupSyncPlan {
  kept: ZaloGroup[];
  toFetch: string[];
  removedCount: number;
}

/**
 * Diff `getAllGroups().gridVerMap` against cached `ZaloGroup` entries so unchanged
 * groups skip `getGroupInfo` calls during boot and periodic syncs.
 */
export function computeGroupSyncPlan(
  gridVerMap: Record<string, string | number>,
  cachedGroups: ReadonlyArray<ZaloGroup>,
  forceFull = false,
): GroupSyncPlan {
  const cachedById = new Map<string, ZaloGroup>();
  for (const g of cachedGroups) cachedById.set(g.groupId, g);

  const activeIds = new Set(Object.keys(gridVerMap));
  const kept: ZaloGroup[] = [];
  const toFetch: string[] = [];

  for (const gid of activeIds) {
    const version = String(gridVerMap[gid] ?? '');
    const cached = cachedById.get(gid);
    if (
      !forceFull
      && cached
      && cached.name
      && cached.version !== undefined
      && cached.version === version
    ) {
      kept.push(cached);
    } else {
      toFetch.push(gid);
    }
  }

  let removedCount = 0;
  for (const g of cachedGroups) {
    if (!activeIds.has(g.groupId)) removedCount++;
  }

  return { kept, toFetch, removedCount };
}

/** Update `groupsCache` from a raw `getGroupInfo` payload entry. */
export function upsertGroupFromInfo(
  groupId: string,
  raw: {
    name?: string;
    totalMember?: number;
    memVerList?: unknown[];
    memberIds?: unknown[];
    version?: string | number;
  } | null | undefined,
): void {
  if (!raw) return;
  const tid = store.getTopicByZalo(groupId, ThreadType.Group);
  const mappedName = tid ? store.getEntryByTopic(tid)?.name : undefined;
  const name = String(raw.name || mappedName || groupId).trim();
  const memberCount = typeof raw.totalMember === 'number'
    ? raw.totalMember
    : Array.isArray(raw.memVerList)
      ? raw.memVerList.length
      : Array.isArray(raw.memberIds)
        ? raw.memberIds.length
        : undefined;

  groupsCache.upsert({
    groupId,
    name,
    ...(memberCount !== undefined ? { totalMember: memberCount } : {}),
    ...(raw.version !== undefined ? { version: String(raw.version) } : {}),
  });
}

/** Sync `aliasCache` + `friendsCache` + `userCache` from Zalo. */
export async function refreshFriendsAndAliases(
  api: ZaloAPI,
  opts?: { includeAliases?: boolean },
): Promise<void> {
  if (_friendsSync) return _friendsSync;
  const includeAliases = opts?.includeAliases ?? true;

  _friendsSync = (async () => {
    if (includeAliases) {
      const aliasResult = await api.getAliasList().catch(() => null) as {
        items?: Array<{ userId: string; alias: string }>;
      } | null;
      if (Array.isArray(aliasResult?.items)) {
        aliasCache.setAll(aliasResult.items);
      }
    }

    const friends = await api.getAllFriends().catch(() => null as unknown);
    if (!Array.isArray(friends)) return;

    const normalized = (friends as Array<{
      userId?: string | number;
      uid?: string | number;
      displayName?: string;
      zaloName?: string;
      username?: string;
    }>)
      .map((f) => {
        const userId = String(f.userId ?? f.uid ?? '').trim();
        const displayName = String(f.displayName ?? f.zaloName ?? f.username ?? userId).trim();
        return { userId, displayName };
      })
      .filter((f) => Boolean(f.userId));

    friendsCache.set(normalized);
    for (const f of normalized) {
      if (f.displayName && f.displayName !== f.userId) {
        userCache.save(f.userId, f.displayName);
      }
    }
  })().finally(() => { _friendsSync = null; });

  return _friendsSync;
}

/** Sync group `left` flags against `activeGroupIds` without deleting mappings. */
function syncGroupLeftStateAgainstActiveGroups(activeGroupIds: Set<string>): number {
  const markedLeft: string[] = [];
  let rejoined = 0;
  for (const entry of store.all()) {
    if (entry.type !== ThreadType.Group) continue;
    const isActive = activeGroupIds.has(entry.zaloId);
    if (!isActive && !entry.left) {
      if (store.setLeft(entry.topicId, true)) {
        markedLeft.push(`${entry.name} (${entry.zaloId})`);
      }
    } else if (isActive && entry.left) {
      if (store.setLeft(entry.topicId, false)) {
        rejoined++;
      }
    }
  }
  if (markedLeft.length > 0) {
    terminal.status('topics', `marked ${markedLeft.length} left group(s)`, 'warn');
  }
  if (rejoined > 0) {
    terminal.status('topics', `restored ${rejoined} rejoined group(s)`, 'info');
  }
  return markedLeft.length;
}

/**
 * Sync `groupsCache` via `api.getAllGroups()` and incremental `api.getGroupInfo()` batches.
 * Optionally updates `left` state on Telegram group topics from the same `getAllGroups()` response.
 */
export async function refreshGroupsIncremental(
  api: ZaloAPI,
  opts?: { forceFull?: boolean; pruneTopics?: boolean; batchDelayMs?: number },
): Promise<{ total: number; fetched: number; prunedTopics: number }> {
  if (_groupsSync) return _groupsSync;
  const forceFull = opts?.forceFull ?? false;
  const pruneTopics = opts?.pruneTopics ?? false;
  const batchDelayMs = opts?.batchDelayMs ?? GROUP_INFO_BATCH_DELAY_MS;

  _groupsSync = (async () => {
    const groupsResp = await api.getAllGroups().catch(() => null) as {
      gridVerMap?: Record<string, string | number>;
    } | null;
    const gridVerMap = groupsResp?.gridVerMap;
    if (!gridVerMap || typeof gridVerMap !== 'object') {
      return { total: groupsCache.stats().count, fetched: 0, prunedTopics: 0 };
    }

    const activeIds = new Set(Object.keys(gridVerMap));
    const prunedTopics = pruneTopics ? syncGroupLeftStateAgainstActiveGroups(activeIds) : 0;

    const currentCached = groupsCache.getAll();
    const { kept, toFetch, removedCount } = computeGroupSyncPlan(gridVerMap, currentCached, forceFull);
    if (toFetch.length === 0 && removedCount === 0 && !forceFull) {
      return { total: kept.length, fetched: 0, prunedTopics };
    }

    const fetchedGroups: ZaloGroup[] = [];
    for (let i = 0; i < toFetch.length; i += GROUP_INFO_BATCH_SIZE) {
      if (i > 0 && batchDelayMs > 0) {
        await new Promise((r) => setTimeout(r, batchDelayMs));
      }
      const batch = toFetch.slice(i, i + GROUP_INFO_BATCH_SIZE);
      const info = await api.getGroupInfo(batch).catch(() => null) as {
        gridInfoMap?: Record<string, { name?: string; totalMember?: number }>;
      } | null;
      const map = info?.gridInfoMap ?? {};

      for (const gid of batch) {
        const g = map[gid];
        const tid = store.getTopicByZalo(gid, ThreadType.Group);
        const mappedName = tid ? store.getEntryByTopic(tid)?.name : undefined;
        const version = String(gridVerMap[gid] ?? '');
        if (g) {
          fetchedGroups.push({
            groupId: gid,
            name: String(g.name || mappedName || gid),
            totalMember: Number(g.totalMember ?? 0),
            version,
          });
        } else {
          const prev = currentCached.find((c) => c.groupId === gid);
          if (prev || mappedName) {
            fetchedGroups.push({
              groupId: gid,
              name: prev?.name || mappedName || gid,
              totalMember: prev?.totalMember ?? 0,
              version,
            });
          }
        }
      }
    }

    const merged = [...kept, ...fetchedGroups];
    groupsCache.set(merged);
    return { total: merged.length, fetched: toFetch.length, prunedTopics };
  })().finally(() => { _groupsSync = null; });

  return _groupsSync;
}

/** Run a single-flight directory sync (`aliases` + `friends` + `groups`). */
export async function syncDirectory(
  api: ZaloAPI,
  opts?: { forceFull?: boolean; pruneTopics?: boolean; includeAliases?: boolean },
): Promise<void> {
  if (_directorySync) return _directorySync;
  _directorySync = (async () => {
    await Promise.all([
      refreshFriendsAndAliases(api, { includeAliases: opts?.includeAliases ?? true }),
      refreshGroupsIncremental(api, {
        forceFull: opts?.forceFull ?? false,
        pruneTopics: opts?.pruneTopics ?? true,
      }),
    ]);
  })().finally(() => { _directorySync = null; });

  return _directorySync;
}

/**
 * Schedule delayed post-boot/reconnect group sync + topic pruning (5s after listener starts)
 * and ensure the 30-minute periodic background sync timer is active.
 */
export function startDirectorySyncSchedule(
  getApi: () => ZaloAPI | null,
  opts?: { delayMs?: number; intervalMs?: number },
): void {
  const delayMs = opts?.delayMs ?? DIRECTORY_BOOT_DELAY_MS;
  const intervalMs = opts?.intervalMs ?? DIRECTORY_SYNC_INTERVAL_MS;

  if (_bootSyncTimer) {
    clearTimeout(_bootSyncTimer);
    _bootSyncTimer = null;
  }

  _bootSyncTimer = setTimeout(() => {
    _bootSyncTimer = null;
    const api = getApi();
    if (!api) return;
    void refreshGroupsIncremental(api, { forceFull: false, pruneTopics: true })
      .then((res) => {
        console.log(`[DirectorySync] Post-boot group sync complete: total=${res.total}, fetched=${res.fetched}, markedLeft=${res.prunedTopics}`);
      })
      .catch((err) => {
        console.warn('[DirectorySync] Post-boot group sync failed:', err);
      });
  }, delayMs);
  _bootSyncTimer.unref?.();

  if (!_periodicSyncTimer) {
    _periodicSyncTimer = setInterval(() => {
      const api = getApi();
      if (!api) return;
      void syncDirectory(api, { forceFull: false, pruneTopics: true, includeAliases: true })
        .then(() => {
          console.log(`[DirectorySync] Periodic sync complete: friends=${friendsCache.stats().count}, groups=${groupsCache.stats().count}`);
        })
        .catch((err) => {
          console.warn('[DirectorySync] Periodic sync failed:', err);
        });
    }, intervalMs);
    _periodicSyncTimer.unref?.();
  }
}

/** Clear scheduled boot and periodic directory sync timers on shutdown. */
export function stopDirectorySyncTimers(): void {
  if (_bootSyncTimer) {
    clearTimeout(_bootSyncTimer);
    _bootSyncTimer = null;
  }
  if (_periodicSyncTimer) {
    clearInterval(_periodicSyncTimer);
    _periodicSyncTimer = null;
  }
}
