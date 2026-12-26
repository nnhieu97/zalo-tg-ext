import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { gzipSync, gunzipSync } from 'zlib';
import path from 'path';
import type { FileLocation } from '@mtcute/node';
import { config } from './config.js';
import { escapeHtml, truncate } from './utils/format.js';

/**
 * Track Zalo message IDs recently recalled from Telegram side.
 * The undo event handler checks this to avoid sending duplicate
 * "🗑 đã thu hồi" notifications for recalls we initiated ourselves.
 */
export const recentlyRecalledMsgIds = new Set<string>();
export function markRecalled(msgId: string): void {
  recentlyRecalledMsgIds.add(msgId);
  setTimeout(() => recentlyRecalledMsgIds.delete(msgId), 5_000);
}

/**
 * Track Zalo message IDs whose recall was already notified to Telegram.
 *
 * After a reconnect, the catch-up sync (requestOldMessages) replays undo
 * events that were already delivered live — without this dedupe the same
 * "🗑 đã thu hồi" notice is sent again (issue #65). A Zalo message can only
 * be recalled once, so entries never expire; the set is bounded FIFO.
 */
const RECALL_NOTIFIED_MAX = 20_000;
const _recallNotifiedMsgIds = new Set<string>();
export const recallNotifiedStore = {
  has(msgId: string): boolean {
    return _recallNotifiedMsgIds.has(msgId);
  },
  /** Returns true (and marks) if this recall was NOT notified before. */
  markIfFirst(msgId: string): boolean {
    if (_recallNotifiedMsgIds.has(msgId)) return false;
    if (_recallNotifiedMsgIds.size >= RECALL_NOTIFIED_MAX) {
      const oldest = _recallNotifiedMsgIds.values().next().value as string | undefined;
      if (oldest !== undefined) _recallNotifiedMsgIds.delete(oldest);
    }
    _recallNotifiedMsgIds.add(msgId);
    return true;
  },
  /** Unmark (e.g. when the notification send failed and may be retried). */
  unmark(msgId: string): void {
    _recallNotifiedMsgIds.delete(msgId);
  },
  stats(): { entries: number } {
    return { entries: _recallNotifiedMsgIds.size };
  },
};

export interface PendingUndoEntry {
  zaloMsgIds: string[];
  zaloId:     string;
  threadType: 0 | 1;
  topicId?:   number;
  ts:         number;
}

export interface PendingAdminDeleteEntry extends PendingUndoEntry {
  actorName: string;
  silent:    boolean;
}

const PENDING_MSG_ACTION_TTL_MS = 120_000;
const PENDING_MSG_ACTION_MAX = 500;

/**
 * Create a bounded, TTL-pruned in-memory store for Zalo message actions (`undo`,
 * `chat.delete`) that arrive while the target message is still in-flight.
 */
function createPendingMsgActionStore<T extends PendingUndoEntry>() {
  const byId = new Map<string, T>();

  const prune = (now = Date.now()): void => {
    for (const [id, entry] of byId) {
      if (now - entry.ts > PENDING_MSG_ACTION_TTL_MS) byId.delete(id);
    }
  };

  const deleteEntry = (entry: T): void => {
    for (const key of entry.zaloMsgIds) {
      if (byId.get(key) === entry) byId.delete(key);
    }
  };

  return {
    stash(input: Omit<T, 'ts'>, now = Date.now()): void {
      const validIds = Array.from(new Set(input.zaloMsgIds.filter(id => id && id !== '0')));
      if (validIds.length === 0) return;
      prune(now);

      for (const id of validIds) {
        const existing = byId.get(id);
        if (existing) deleteEntry(existing);
      }

      while (byId.size + validIds.length > PENDING_MSG_ACTION_MAX) {
        const oldest = byId.values().next().value as T | undefined;
        if (!oldest) break;
        deleteEntry(oldest);
      }

      const entry = { ...input, zaloMsgIds: validIds, ts: now } as T;
      for (const id of validIds) byId.set(id, entry);
    },

    consume(zaloMsgIds: readonly string[], now = Date.now()): T | undefined {
      prune(now);
      for (const id of zaloMsgIds) {
        if (!id || id === '0') continue;
        const entry = byId.get(id);
        if (!entry) continue;
        deleteEntry(entry);
        return entry;
      }
      return undefined;
    },

    clear(): void {
      byId.clear();
    },

    stats(): { entries: number } {
      prune();
      return { entries: new Set(byId.values()).size };
    },
  };
}

/**
 * Stash Zalo recall (`undo`) events that arrive while the target message
 * (e.g. a photo/album/video/file) is still downloading or uploading to Telegram
 * and has not yet been saved into `msgStore`.
 */
export const pendingUndoStore = createPendingMsgActionStore<PendingUndoEntry>();

/**
 * Stash Zalo admin-delete (`chat.delete`) events that arrive while the target
 * message is actively downloading or uploading to Telegram.
 */
export const pendingAdminDeleteStore = createPendingMsgActionStore<PendingAdminDeleteEntry>();

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TopicEntry {
  topicId: number;
  zaloId:  string;   // threadId (UID for DMs, groupId for groups)
  type:    0 | 1;    // 0 = ThreadType.User, 1 = ThreadType.Group
  name:    string;   // contact name or group name
  left?:   boolean;  // true when user left / was removed / blocked from group
}

interface StoreData {
  /** Bound Telegram supergroup ID (1-1 with this topics.json). */
  tgGroupId?: number;
  /** topicId (as string key) → entry */
  topics:     Record<string, TopicEntry>;
  /** `${type}:${zaloId}` → topicId */
  zaloIndex:  Record<string, number>;
}

// ── Internal ──────────────────────────────────────────────────────────────────

const filePath = path.resolve(config.dataDir, 'topics.json');

function load(): StoreData {
  if (!existsSync(filePath)) return { tgGroupId: config.telegram.groupId, topics: {}, zaloIndex: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as StoreData;
    if (
      typeof parsed.tgGroupId === 'number'
      && parsed.tgGroupId !== config.telegram.groupId
    ) {
      console.warn(
        `[Store] topics.json belongs to TG group ${parsed.tgGroupId}, current TG_GROUP_ID=${config.telegram.groupId} — ignoring stale mappings.`,
      );
      return { tgGroupId: config.telegram.groupId, topics: {}, zaloIndex: {} };
    }
    return parsed;
  } catch {
    return { tgGroupId: config.telegram.groupId, topics: {}, zaloIndex: {} };
  }
}

let _onTopicsPersisted: (() => void) | null = null;

export function setOnTopicsPersisted(cb: (() => void) | null): void {
  _onTopicsPersisted = cb;
}

export function getTopicsFilePath(): string {
  return filePath;
}

function normalizeTopicEntry(entry: TopicEntry): TopicEntry {
  return {
    topicId: entry.topicId,
    zaloId: entry.zaloId,
    type: entry.type,
    name: entry.name,
    ...(entry.type === 1 && entry.left === true ? { left: true } : {}),
  };
}

export function validateTopicsJson(rawJson: string, expectedTgGroupId?: number): StoreData | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.tgGroupId !== undefined) {
      if (typeof obj.tgGroupId !== 'number' || !Number.isSafeInteger(obj.tgGroupId)) return null;
      if (expectedTgGroupId !== undefined && obj.tgGroupId !== expectedTgGroupId) return null;
    }
    if (!obj.topics || typeof obj.topics !== 'object' || Array.isArray(obj.topics)) return null;
    if (!obj.zaloIndex || typeof obj.zaloIndex !== 'object' || Array.isArray(obj.zaloIndex)) return null;

    const rawTopics = obj.topics as Record<string, unknown>;
    const topicKeys = Object.keys(rawTopics);
    if (topicKeys.length === 0) return null;

    const topics: Record<string, TopicEntry> = {};
    const zaloIndex: Record<string, number> = {};

    for (const [key, val] of Object.entries(rawTopics)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
      const entry = val as Record<string, unknown>;
      if (
        typeof entry.topicId !== 'number'
        || !Number.isSafeInteger(entry.topicId)
        || entry.topicId <= 0
        || String(entry.topicId) !== key
        || typeof entry.zaloId !== 'string'
        || entry.zaloId.length === 0
        || (entry.type !== 0 && entry.type !== 1)
        || typeof entry.name !== 'string'
      ) {
        return null;
      }
      topics[key] = normalizeTopicEntry({
        topicId: entry.topicId,
        zaloId: entry.zaloId,
        type: entry.type,
        name: entry.name,
        left: entry.left === true,
      });
      zaloIndex[zaloKey(entry.zaloId, entry.type)] = entry.topicId;
    }

    return {
      tgGroupId: typeof obj.tgGroupId === 'number' ? obj.tgGroupId : (expectedTgGroupId ?? config.telegram.groupId),
      topics,
      zaloIndex,
    };
  } catch {
    return null;
  }
}

function persist(data: StoreData, notify = true): void {
  data.tgGroupId = config.telegram.groupId;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = filePath + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
  if (notify) _onTopicsPersisted?.();
}

function zaloKey(zaloId: string, type: 0 | 1): string {
  return `${type}:${zaloId}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

let _data: StoreData = load();

export const store = {
  /** Find an existing Telegram topic ID for a given Zalo conversation. */
  getTopicByZalo(zaloId: string, type: 0 | 1): number | undefined {
    return _data.zaloIndex[zaloKey(zaloId, type)];
  },

  /** Look up the Zalo conversation linked to a Telegram topic. */
  getEntryByTopic(topicId: number): TopicEntry | undefined {
    return _data.topics[String(topicId)];
  },

  /** Persist a new topic ↔ Zalo mapping. */
  set(entry: TopicEntry): void {
    // Keep the two indexes strictly one-to-one. Reusing a Telegram topic for a
    // different Zalo thread must remove the old reverse lookup, and remapping a
    // Zalo thread to a new topic must remove the stale topic entry.
    const previousAtTopic = _data.topics[String(entry.topicId)];
    if (previousAtTopic) {
      const previousKey = zaloKey(previousAtTopic.zaloId, previousAtTopic.type);
      if (previousKey !== zaloKey(entry.zaloId, entry.type)
        && _data.zaloIndex[previousKey] === entry.topicId) {
        delete _data.zaloIndex[previousKey];
      }
    }

    const key = zaloKey(entry.zaloId, entry.type);
    const previousTopicId = _data.zaloIndex[key];
    if (previousTopicId !== undefined && previousTopicId !== entry.topicId) {
      delete _data.topics[String(previousTopicId)];
    }

    _data.topics[String(entry.topicId)] = normalizeTopicEntry(entry);
    _data.zaloIndex[key] = entry.topicId;
    persist(_data);
  },

  /** Update the stored display name for an existing topic mapping. */
  updateName(topicId: number, name: string): void {
    const entry = _data.topics[String(topicId)];
    if (!entry || entry.name === name) return;
    entry.name = name;
    persist(_data);
  },

  /** Mark or unmark a group topic mapping as temporarily left/removed/blocked. */
  setLeft(topicId: number, left: boolean): boolean {
    const entry = _data.topics[String(topicId)];
    if (!entry || entry.type !== 1) return false;
    const isCurrentlyLeft = entry.left === true;
    if (isCurrentlyLeft === left) return false;
    if (left) {
      entry.left = true;
    } else {
      delete entry.left;
    }
    persist(_data);
    return true;
  },

  /** All entries (for diagnostics). */
  all(): TopicEntry[] {
    return Object.values(_data.topics);
  },

  /** Remove a mapping by Telegram topicId. Returns the removed entry or undefined. */
  remove(topicId: number): TopicEntry | undefined {
    const entry = _data.topics[String(topicId)];
    if (!entry) return undefined;
    delete _data.topics[String(topicId)];
    const key = zaloKey(entry.zaloId, entry.type);
    if (_data.zaloIndex[key] === topicId) {
      delete _data.zaloIndex[key];
    }
    persist(_data);
    return entry;
  },

  /** Validate JSON backup, persist atomically to disk, and refresh in-memory store. */
  restoreFromJson(rawJson: string): boolean {
    const validated = validateTopicsJson(rawJson, config.telegram.groupId);
    if (!validated) return false;
    _data = validated;
    persist(_data, false);
    return true;
  },

  /** Re-read from disk (useful after external edits). */
  reload(): void {
    _data = load();
  },

  stats(): { topics: number; sizeBytes: number } {
    const raw = JSON.stringify(_data);
    return { topics: Object.keys(_data.topics).length, sizeBytes: raw.length };
  },
};

// ── Message ID mapping (in-memory, not persisted) ─────────────────────────────

/**
 * Data needed to quote a Zalo message when replying.
 * Field names match what zca-js sendMessage reads from the `quote` param.
 */
export interface ZaloQuoteData {
  msgId:    string;
  cliMsgId: string;
  uidFrom:  string;
  ts:       string;
  msgType:  string;
  content:  string | Record<string, unknown>;
  ttl:      number;
  /** The Zalo conversation ID (group ID or peer UID) this message belongs to. */
  zaloId:   string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

const MSG_CACHE_MAX = 10000;

// ── Persistence helpers for msgStore ─────────────────────────────────────────
//
// On-disk format v2 (compact):
//   {
//     "v": 2,
//     "s": [str0, str1, ...],          ← string intern table
//     "p": [[zaloMsgId, tgMsgId], ...] ← pairs (same as v1)
//     "q": [[tgMsgId, msgId, cliMsgId, uidFromIdx, ts, msgTypeIdx,
//             content, ttl, zaloIdIdx, threadType], ...]
//   }
//   *Idx values are integer indices into s[].
//   Saves ~40-60% vs v1 by eliminating repeated field names and interning
//   zaloId / uidFrom / msgType strings (high repetition across entries).
//   Backward-compatible: v1 files without "v" field load fine.

interface MsgMapV1 {
  pairs:  [string, number][];
  quotes: [number, ZaloQuoteData][];
}
interface MsgMapV2 {
  v: 2;
  s: string[];
  p: [string, number][];
  q: [number, string, string, number, string, number, string | Record<string, unknown>, number, number, 0 | 1][];
}
type MsgMapFile = MsgMapV1 | MsgMapV2;

interface MsgMapData {
  pairs:  [string, number][];
  quotes: [number, ZaloQuoteData][];
}

const _msgMapFile = path.resolve(config.dataDir, 'msg-map.json');

function _loadMsgMap(): MsgMapData {
  if (!existsSync(_msgMapFile)) return { pairs: [], quotes: [] };
  try {
    let buf = readFileSync(_msgMapFile);
    // Detect gzip by magic bytes 0x1F 0x8B
    if (buf[0] === 0x1F && buf[1] === 0x8B) buf = gunzipSync(buf);
    const raw = JSON.parse(buf.toString('utf8')) as MsgMapFile;
    // v2 compact format
    if ('v' in raw && raw.v === 2) {
      const { s, p, q } = raw;
      // Filter out sentinel "0" / empty pairs (came from undefined realMsgId)
      const pairs = p.filter(([k]) => k && k !== '0');
      const quotes: [number, ZaloQuoteData][] = q.map(
        ([tgId, msgId, cliMsgId, uidIdx, ts, typeIdx, content, ttl, zaloIdx, threadType]) => [
          tgId,
          {
            msgId,
            cliMsgId,
            uidFrom:    s[uidIdx]!,
            ts,
            msgType:    s[typeIdx]!,
            content,
            ttl,
            zaloId:     s[zaloIdx]!,
            threadType,
          } satisfies ZaloQuoteData,
        ],
      );
      return { pairs, quotes };
    }
    // v1 legacy format — also filter zeros
    const v1 = raw as MsgMapData;
    return { pairs: v1.pairs.filter(([k]) => k && k !== '0'), quotes: v1.quotes };
  } catch { return { pairs: [], quotes: [] }; }
}

let _msgPersistTimer: ReturnType<typeof setTimeout> | null = null;
function _scheduleMsgPersist(): void {
  if (_msgPersistTimer) return;
  _msgPersistTimer = setTimeout(() => {
    _msgPersistTimer = null;
    try {
      mkdirSync(path.dirname(_msgMapFile), { recursive: true });

      // Build string intern table: collect all zaloId, uidFrom, msgType values
      const _internMap = new Map<string, number>();
      const _intern: string[] = [];
      const _idx = (s: string): number => {
        let i = _internMap.get(s);
        if (i === undefined) { i = _intern.length; _internMap.set(s, i); _intern.push(s); }
        return i;
      };

      const q: MsgMapV2['q'] = [];
      for (const [tgId, qt] of _tgToQuote) {
        q.push([
          tgId,
          qt.msgId,
          qt.cliMsgId,
          _idx(qt.uidFrom),
          qt.ts,
          _idx(qt.msgType),
          qt.content,
          qt.ttl,
          _idx(qt.zaloId),
          qt.threadType,
        ]);
      }

      const data: MsgMapV2 = {
        v: 2,
        s: _intern,
        // Skip sentinel "0" / empty keys — they carry no useful information
        p: _msgKeyOrder.filter(k => k && k !== '0').map(k => [k, _zaloToTg.get(k)!] as [string, number]),
        q,
      };
      // gzip the JSON — reduces file size ~70% with zero new deps
      const _tmpMsg = _msgMapFile + '.tmp';
      writeFileSync(_tmpMsg, gzipSync(JSON.stringify(data), { level: 9 }));
      renameSync(_tmpMsg, _msgMapFile);
    } catch (e) {
      console.warn('[msgStore] Failed to persist msg-map:', e);
    }
  }, 1000);
}

// ── In-memory state (pre-loaded from disk) ────────────────────────────────────

/** zaloMsgId → Telegram message_id (used to find TG reply target) */
const _zaloToTg = new Map<string, number>();
/** Telegram message_id → Zalo quote data (used when TG user replies) */
const _tgToQuote = new Map<number, ZaloQuoteData>();
/** Insertion-order keys for eviction */
const _msgKeyOrder: string[] = [];
/** Số lượng zaloMsgId trỏ đến mỗi tgMsgId (để tránh xoá quote sớm) */
const _tgRefCount = new Map<number, number>();

type SelfEchoPatch = Partial<Pick<ZaloQuoteData, 'msgId' | 'cliMsgId' | 'msgType' | 'content' | 'ts' | 'ttl'>>;
const SELF_ECHO_TTL_MS = 30_000;
const _pendingSelfEchoes = new Map<string, { patch: SelfEchoPatch; ts: number }>();

function prunePendingSelfEchoes(now = Date.now()): void {
  for (const [key, entry] of _pendingSelfEchoes) {
    if (now - entry.ts > SELF_ECHO_TTL_MS) _pendingSelfEchoes.delete(key);
  }
}

function _evictOne(): void {
  const old = _msgKeyOrder.shift();
  if (!old) return;
  const oldTg = _zaloToTg.get(old);
  _zaloToTg.delete(old);
  if (oldTg !== undefined) {
    const remaining = (_tgRefCount.get(oldTg) ?? 1) - 1;
    if (remaining <= 0) {
      _tgRefCount.delete(oldTg);
      _tgToQuote.delete(oldTg);
    } else {
      _tgRefCount.set(oldTg, remaining);
    }
  }
}

// Load persisted data immediately
{
  const saved = _loadMsgMap();
  for (const [zaloId, tgId] of saved.pairs) {
    if (!_zaloToTg.has(zaloId)) {
      _msgKeyOrder.push(zaloId);
      _tgRefCount.set(tgId, (_tgRefCount.get(tgId) ?? 0) + 1);
    }
    _zaloToTg.set(zaloId, tgId);
  }
  for (const [tgId, quote] of saved.quotes) {
    _tgToQuote.set(tgId, quote);
  }
  // Trim if over limit (file may have grown beyond MSG_CACHE_MAX)
  while (_msgKeyOrder.length > MSG_CACHE_MAX) _evictOne();
}

type MsgMappedListener = (tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData) => void;
let _onMsgMapped: MsgMappedListener | null = null;

/** Register a hook invoked whenever `msgStore.save()` records a new mapping. */
export function setOnMsgMapped(fn: MsgMappedListener | null): void {
  _onMsgMapped = fn;
}

export const msgStore = {
  /**
   * Save a bidirectional mapping after a Zalo message is forwarded to Telegram.
   * @param tgMsgId      The Telegram message_id of the forwarded message.
   * @param zaloMsgIds   One or more Zalo IDs (msgId, realMsgId) that refer to the same message.
   * @param quote        Data needed to quote this message in future sends.
   */
  save(tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData): void {
    // Drop sentinel "0" and empty IDs — they are realMsgId=0 placeholders,
    // nobody ever queries getTgMsgId("0") so storing them is pure waste.
    const validIds = Array.from(new Set(zaloMsgIds.filter(id => id && id !== '0')));
    const newIdCount = validIds.reduce((count, id) => count + (_zaloToTg.has(id) ? 0 : 1), 0);
    while (_msgKeyOrder.length + newIdCount > MSG_CACHE_MAX) _evictOne();
    for (const id of validIds) {
      const previousTgId = _zaloToTg.get(id);
      if (previousTgId === undefined) {
        _tgRefCount.set(tgMsgId, (_tgRefCount.get(tgMsgId) ?? 0) + 1);
        _msgKeyOrder.push(id);
      } else if (previousTgId !== tgMsgId) {
        const previousRemaining = (_tgRefCount.get(previousTgId) ?? 1) - 1;
        if (previousRemaining <= 0) {
          _tgRefCount.delete(previousTgId);
          _tgToQuote.delete(previousTgId);
        } else {
          _tgRefCount.set(previousTgId, previousRemaining);
        }
        _tgRefCount.set(tgMsgId, (_tgRefCount.get(tgMsgId) ?? 0) + 1);
      }
      _zaloToTg.set(id, tgMsgId);
    }
    const mergedQuote: ZaloQuoteData = { ...quote };
    if (!mergedQuote.cliMsgId || mergedQuote.cliMsgId === '0') {
      prunePendingSelfEchoes();
      for (const id of validIds) {
        const pending = _pendingSelfEchoes.get(id);
        if (pending) {
          Object.assign(mergedQuote, pending.patch);
          _pendingSelfEchoes.delete(id);
          break;
        }
      }
    }
    _tgToQuote.set(tgMsgId, mergedQuote);
    _scheduleMsgPersist();
    if (_onMsgMapped && validIds.length > 0) {
      try {
        _onMsgMapped(tgMsgId, validIds, mergedQuote);
      } catch (err) {
        console.error('[msgStore] onMsgMapped listener error:', err);
      }
    }
  },

  /**
   * Stash self-echo metadata briefly when Zalo's WebSocket echo beats the
   * outbound `api.sendMessage` HTTP response so `msgStore.save()` can merge
   * `cliMsgId` and content immediately.
   */
  stashPendingSelfEcho(zaloMsgIds: string[], patch: SelfEchoPatch): void {
    const validIds = zaloMsgIds.filter(id => id && id !== '0');
    if (validIds.length === 0) return;
    const now = Date.now();
    prunePendingSelfEchoes(now);
    for (const id of validIds) {
      _pendingSelfEchoes.set(id, { patch, ts: now });
    }
  },

  /** Get the Telegram message_id for a given Zalo message ID. */
  getTgMsgId(zaloMsgId: string): number | undefined {
    return _zaloToTg.get(zaloMsgId);
  },

  /** Get the Zalo quote data for a given Telegram message_id (for TG→Zalo replies). */
  getQuote(tgMsgId: number): ZaloQuoteData | undefined {
    return _tgToQuote.get(tgMsgId);
  },

  /** Return up to `limit` newest stored Zalo quotes with valid IDs for a given thread. */
  getRecentQuotesByZalo(
    zaloId: string,
    threadType: 0 | 1,
    limit = 5,
  ): Array<{ tgMsgId: number; quote: ZaloQuoteData }> {
    const matches: Array<{ tgMsgId: number; quote: ZaloQuoteData }> = [];
    for (const [tgMsgId, quote] of _tgToQuote.entries()) {
      if (
        quote.zaloId === zaloId
        && quote.threadType === threadType
        && /^\d+$/.test(quote.msgId)
        && quote.msgId !== '0'
        && /^\d+$/.test(quote.cliMsgId)
        && quote.cliMsgId !== '0'
      ) {
        matches.push({ tgMsgId, quote });
      }
    }
    matches.sort((a, b) => b.tgMsgId - a.tgMsgId);
    return matches.slice(0, limit);
  },

  /** Find the latest stored Zalo quote metadata for a given thread (e.g. for deleteChat). */
  getLastQuoteByZalo(zaloId: string, threadType: 0 | 1): ZaloQuoteData | undefined {
    return this.getRecentQuotesByZalo(zaloId, threadType, 1)[0]?.quote;
  },

  /**
   * Patch quote metadata from a self-echo message.
   * This is crucial for TG→Zalo media messages: initial placeholder quote data
   * (msgType=webchat, content='[Voice]'...) is replaced with the real Zalo
   * payload so later replies render native quote previews in Zalo.
   */
  updateQuoteFromEcho(
    tgMsgId: number,
    patch: Partial<Pick<ZaloQuoteData, 'msgId' | 'cliMsgId' | 'msgType' | 'content' | 'ts' | 'ttl'>>,
  ): void {
    const quote = _tgToQuote.get(tgMsgId);
    if (!quote) return;
    Object.assign(quote, patch);
    _scheduleMsgPersist();
  },

  /**
   * Update the cliMsgId on an existing quote entry.
   * Used when the Zalo echo event provides the real cliMsgId after a TG→Zalo send.
   */
  updateQuoteCliMsgId(tgMsgId: number, cliMsgId: string): void {
    const quote = _tgToQuote.get(tgMsgId);
    if (quote) {
      quote.cliMsgId = cliMsgId;
      _scheduleMsgPersist();
    }
  },

  stats(): { cacheSize: number; keyOrderLen: number; quoteCount: number } {
    return { cacheSize: _zaloToTg.size, keyOrderLen: _msgKeyOrder.length, quoteCount: _tgToQuote.size };
  },
};

// ── User cache (persisted to disk, gzip compact) ──────────────────────────────
//
// On-disk format (user-cache.json.gz):
//   { "u": {"uid":"name",...}, "g": {"groupId":{"normName":"uid",...},...} }
//
// Techniques for minimum file size + maximum read speed:
//   • Flat objects (no per-entry field names) → uid/name stored once
//   • normName pre-computed at write → O(1) Map lookup at read, no re-normalize
//   • gzip level 9 → ~70% smaller (Vietnamese names compress extremely well)
//   • Debounced write (2 s) → batches rapid saves into one write
//   • In-memory Maps → all gets are O(1), disk only read on startup

/**
 * Lightweight cache of Zalo uid ↔ display name.
 * Populated automatically as messages arrive; used to resolve TG @mention text
 * back to a Zalo UID when forwarding TG → Zalo.
 */
const USER_CACHE_MAX  = 5000;
const _uidToName      = new Map<string, string>();
const _normToUid      = new Map<string, string>();
/** zaloId → (normalizedName → uid) — collision-safe per-group lookup */
const _groupNameToUid = new Map<string, Map<string, string>>();
/** zaloId → (uid → exact display name) — prevents group names polluting global contact names */
const _groupUidToName = new Map<string, Map<string, string>>();

function _normName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Persistence helpers ───────────────────────────────────────────────────────

const _userCacheFile = path.resolve(config.dataDir, 'user-cache.json.gz');

interface UserCacheDisk {
  /** uid → displayName */
  u: Record<string, string>;
  /** groupId → { normName → uid } */
  g: Record<string, Record<string, string>>;
  /** groupId → { uid → exact displayName } (added in v3; optional for migration) */
  gn?: Record<string, Record<string, string>>;
}

function _loadUserCache(): void {
  if (!existsSync(_userCacheFile)) return;
  try {
    const raw = JSON.parse(gunzipSync(readFileSync(_userCacheFile)).toString('utf8')) as UserCacheDisk;
    for (const [uid, name] of Object.entries(raw.u ?? {})) {
      _uidToName.set(uid, name);
      _normToUid.set(_normName(name), uid);
    }
    for (const [gid, members] of Object.entries(raw.g ?? {})) {
      const m = new Map<string, string>();
      for (const [norm, uid] of Object.entries(members)) m.set(norm, uid);
      _groupNameToUid.set(gid, m);
    }
    for (const [gid, members] of Object.entries(raw.gn ?? {})) {
      _groupUidToName.set(gid, new Map(Object.entries(members)));
    }
  } catch (e) {
    console.warn('[userCache] Failed to load cache:', e);
  }
}

let _userCacheDirty  = false;
let _userCacheTimer: ReturnType<typeof setTimeout> | null = null;

function _scheduleUserCachePersist(): void {
  _userCacheDirty = true;
  if (_userCacheTimer) return;
  _userCacheTimer = setTimeout(() => {
    _userCacheTimer = null;
    if (!_userCacheDirty) return;
    _userCacheDirty = false;
    try {
      mkdirSync(path.dirname(_userCacheFile), { recursive: true });
      const disk: UserCacheDisk = { u: {}, g: {}, gn: {} };
      for (const [uid, name] of _uidToName) disk.u[uid] = name;
      for (const [gid, m] of _groupNameToUid) {
        const obj: Record<string, string> = {};
        for (const [norm, uid] of m) obj[norm] = uid;
        disk.g[gid] = obj;
      }
      for (const [gid, m] of _groupUidToName) {
        const obj: Record<string, string> = {};
        for (const [uid, name] of m) obj[uid] = name;
        disk.gn![gid] = obj;
      }
      const _tmpUser = _userCacheFile + '.tmp';
      writeFileSync(_tmpUser, gzipSync(JSON.stringify(disk), { level: 9 }));
      renameSync(_tmpUser, _userCacheFile);
    } catch (e) {
      console.warn('[userCache] Failed to persist:', e);
    }
  }, 2000);
}

// Load from disk on startup
_loadUserCache();

// ── Public API ────────────────────────────────────────────────────────────────

export const userCache = {
  /** Record a Zalo user seen in a received message. */
  save(uid: string, displayName: string): void {
    // Evict oldest only if new uid (avoid eviction on name update)
    if (!_uidToName.has(uid) && _uidToName.size >= USER_CACHE_MAX) {
      const firstUid = _uidToName.keys().next().value;
      if (firstUid) {
        const oldName = _uidToName.get(firstUid);
        _uidToName.delete(firstUid);
        if (oldName) _normToUid.delete(_normName(oldName));
        // Xoá luôn trong _groupNameToUid để tránh rò rỉ
        for (const [, nameMap] of _groupNameToUid) {
          for (const [norm, uid2] of nameMap) {
            if (uid2 === firstUid) nameMap.delete(norm);
          }
        }
        for (const [, uidMap] of _groupUidToName) uidMap.delete(firstUid);
      }
    }
    const previousName = _uidToName.get(uid);
    if (previousName && previousName !== displayName) {
      const previousNorm = _normName(previousName);
      if (_normToUid.get(previousNorm) === uid) _normToUid.delete(previousNorm);
    }
    _uidToName.set(uid, displayName);
    _normToUid.set(_normName(displayName), uid);
    _scheduleUserCachePersist();
  },

  /** Find a Zalo UID by (normalised) display name. Used for TG→Zalo mention. */
  resolveByName(rawName: string): string | undefined {
    return _normToUid.get(_normName(rawName));
  },

  /** Save display name scoped to a Zalo group for collision-safe resolution. */
  saveForGroup(uid: string, displayName: string, zaloId: string): void {
    // A group member's dName/profile name is contextual and must never replace
    // the account owner's global contact-book name for that UID.
    if (!_uidToName.has(uid)) this.save(uid, displayName);
    let m = _groupNameToUid.get(zaloId);
    if (!m) { m = new Map(); _groupNameToUid.set(zaloId, m); }
    const previousGroupName = _groupUidToName.get(zaloId)?.get(uid);
    if (previousGroupName && previousGroupName !== displayName) {
      const previousNorm = _normName(previousGroupName);
      if (m.get(previousNorm) === uid) m.delete(previousNorm);
    }
    m.set(_normName(displayName), uid);
    let names = _groupUidToName.get(zaloId);
    if (!names) { names = new Map(); _groupUidToName.set(zaloId, names); }
    names.set(uid, displayName);
    _scheduleUserCachePersist();
  },

  /** Resolve UID by name, preferring group-specific lookup over global. */
  resolveByNameInGroup(rawName: string, zaloId: string): string | undefined {
    const norm = _normName(rawName);
    return _groupNameToUid.get(zaloId)?.get(norm) ?? _normToUid.get(norm);
  },

  /** Get display name for a UID. */
  getName(uid: string): string | undefined {
    return _uidToName.get(uid);
  },

  /** Exact display name for a UID inside one group. */
  getNameInGroup(uid: string, zaloId: string): string | undefined {
    return _groupUidToName.get(zaloId)?.get(uid);
  },

  stats(): { users: number; groups: number } {
    return { users: _uidToName.size, groups: _groupNameToUid.size };
  },
};

// ── Alias cache (danh bạ nickname) ───────────────────────────────────────────

/** userId → alias (tên danh bạ người dùng tự đặt) */
const _aliasMap = new Map<string, string>();
/** normalised alias → userId (reverse lookup for mention resolution) */
const _aliasNormToUid = new Map<string, string>();

export const aliasCache = {
  /** Bulk-load from getAliasList response */
  setAll(items: Array<{ userId: string; alias: string }>): void {
    _aliasMap.clear();
    _aliasNormToUid.clear();
    this.merge(items);
    _scheduleDirectoryPersist();
  },

  /** Merge aliases/contact display names into the existing cache. */
  merge(items: Array<{ userId: string; alias?: string; displayName?: string }>): void {
    for (const { userId, alias, displayName } of items) {
      const name = (alias ?? displayName)?.trim();
      if (name) {
        const previous = _aliasMap.get(userId);
        if (previous && previous !== name) {
          const previousNorm = _normName(previous);
          if (_aliasNormToUid.get(previousNorm) === userId) {
            _aliasNormToUid.delete(previousNorm);
          }
        }
        _aliasMap.set(userId, name);
        _aliasNormToUid.set(_normName(name), userId);
      }
    }
  },

  /** Number of cached contact display names / aliases. */
  size(): number {
    return _aliasMap.size;
  },

  /** Find a Zalo UID by alias name (for TG→Zalo mention via alias). */
  resolveByAlias(rawName: string): string | undefined {
    return _aliasNormToUid.get(_normName(rawName));
  },

  /** Get alias for a userId, or undefined if not set */
  get(userId: string): string | undefined {
    return _aliasMap.get(userId);
  },

  /**
   * Build display label: "Alias (Tên thật)" if alias differs from realName,
   * otherwise just realName.
   */
  label(userId: string, realName: string): string {
    const alias = _aliasMap.get(userId);
    if (!alias || alias === realName) return realName;
    return `${alias} (${realName})`;
  },
};

// ── Friends cache (in-memory, TTL-refreshed) ──────────────────────────────────

export interface ZaloFriend {
  userId:      string;
  displayName: string;
  /** tên danh bạ (alias), nếu có */
  alias?:      string;
}

function upsertAliasFromFriend(friend: ZaloFriend): void {
  // Only explicit aliases belong in aliasCache. Copying displayName here made
  // ordinary profile/contact names masquerade as aliases and change randomly
  // whenever getAllFriends refreshed.
  const alias = friend.alias?.trim();
  if (!alias) return;
  aliasCache.merge([{ userId: friend.userId, alias }]);
}

const FRIENDS_TTL_MS = 5 * 60 * 1000; // 5 minutes

let _friends:    ZaloFriend[] = [];
let _friendsTs:  number       = 0;

export const friendsCache = {
  /** Store a fresh friends list. */
  set(list: ZaloFriend[]): void {
    _friends   = list;
    _friendsTs = Date.now();
    for (const friend of list) upsertAliasFromFriend(friend);
    _scheduleDirectoryPersist();
  },

  /** Insert or update a single friend in RAM cache. */
  upsert(friend: ZaloFriend): void {
    const idx = _friends.findIndex(f => f.userId === friend.userId);
    if (idx >= 0) {
      _friends[idx] = { ..._friends[idx]!, ...friend };
    } else {
      _friends.push(friend);
    }
    _friendsTs = Date.now();
    upsertAliasFromFriend(friend);
    _scheduleDirectoryPersist();
  },

  /**
   * Search by substring (case/diacritic-insensitive).
   * Searches alias first, falls back to displayName.
   * Returns up to `limit` results.
   */
  search(query: string, limit = 10): ZaloFriend[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _friends
      .filter(f => {
        const searchName = (f.alias || f.displayName || '').toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        const realName   = f.displayName.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return searchName.includes(q) || realName.includes(q);
      })
      .slice(0, limit);
  },

  /** True if the cache is still fresh. */
  isFresh(): boolean {
    return _friends.length > 0 && Date.now() - _friendsTs < FRIENDS_TTL_MS;
  },

  get(userId: string): ZaloFriend | undefined {
    return _friends.find(f => f.userId === userId);
  },

  getAll(): ZaloFriend[] {
    return [..._friends];
  },

  remove(userId: string): void {
    const next = _friends.filter(f => f.userId !== userId);
    if (next.length !== _friends.length) {
      _friends = next;
      _scheduleDirectoryPersist();
    }
  },

  stats(): { count: number } {
    return { count: _friends.length };
  },
};

// ── Groups cache (in-memory + disk snapshot) ──────────────────────────────────

export interface ZaloGroup {
  groupId:     string;
  name:        string;
  totalMember: number;
  /** Group version token from `getAllGroups().gridVerMap` for incremental sync. */
  version?:    string;
}

const GROUPS_TTL_MS = 5 * 60 * 1000; // 5 minutes
let _groups:   ZaloGroup[] = [];
let _groupsTs: number      = 0;

const _dirCacheFile = path.resolve(config.dataDir, 'directory-cache.json.gz');

interface DirectoryCacheDisk {
  friends: ZaloFriend[];
  groups:  ZaloGroup[];
  aliases: Array<[string, string]>;
}

let _dirPersistTimer: ReturnType<typeof setTimeout> | null = null;
function _scheduleDirectoryPersist(): void {
  if (_dirPersistTimer) return;
  _dirPersistTimer = setTimeout(() => {
    _dirPersistTimer = null;
    try {
      mkdirSync(path.dirname(_dirCacheFile), { recursive: true });
      const payload: DirectoryCacheDisk = {
        friends: _friends,
        groups:  _groups,
        aliases: Array.from(_aliasMap.entries()),
      };
      const tmp = _dirCacheFile + '.tmp';
      writeFileSync(tmp, gzipSync(JSON.stringify(payload), { level: 9 }));
      renameSync(tmp, _dirCacheFile);
    } catch (e) {
      console.warn('[directoryCache] Failed to persist:', e);
    }
  }, 800);
  _dirPersistTimer.unref?.();
}

function _loadDirectoryCache(): void {
  if (!existsSync(_dirCacheFile)) return;
  try {
    const raw = JSON.parse(gunzipSync(readFileSync(_dirCacheFile)).toString('utf8')) as Partial<DirectoryCacheDisk>;
    if (Array.isArray(raw.aliases)) {
      for (const [uid, alias] of raw.aliases) {
        if (uid && alias) {
          _aliasMap.set(uid, alias);
          _aliasNormToUid.set(_normName(alias), uid);
        }
      }
    }
    if (Array.isArray(raw.friends)) {
      _friends = raw.friends.filter((f): f is ZaloFriend => Boolean(f?.userId));
      if (_friends.length > 0) _friendsTs = Date.now();
    }
    if (Array.isArray(raw.groups)) {
      _groups = raw.groups.filter((g): g is ZaloGroup => Boolean(g?.groupId));
      if (_groups.length > 0) _groupsTs = Date.now();
    }
  } catch (e) {
    console.warn('[directoryCache] Failed to load:', e);
  }
}

export const groupsCache = {
  set(list: ZaloGroup[]): void {
    _groups   = list;
    _groupsTs = Date.now();
    _scheduleDirectoryPersist();
  },

  /** Insert or update a single group while preserving known version/member count when omitted. */
  upsert(group: Partial<ZaloGroup> & { groupId: string }): void {
    const idx = _groups.findIndex(g => g.groupId === group.groupId);
    if (idx >= 0) {
      const prev = _groups[idx]!;
      _groups[idx] = {
        groupId:     group.groupId,
        name:        group.name ?? prev.name,
        totalMember: group.totalMember ?? prev.totalMember,
        version:     group.version ?? prev.version,
      };
    } else {
      _groups.push({
        groupId:     group.groupId,
        name:        group.name ?? group.groupId,
        totalMember: group.totalMember ?? 0,
        ...(group.version !== undefined ? { version: group.version } : {}),
      });
    }
    _groupsTs = Date.now();
    _scheduleDirectoryPersist();
  },

  remove(groupId: string): void {
    const next = _groups.filter(g => g.groupId !== groupId);
    if (next.length !== _groups.length) {
      _groups = next;
      _scheduleDirectoryPersist();
    }
  },

  get(groupId: string): ZaloGroup | undefined {
    return _groups.find(g => g.groupId === groupId);
  },

  search(query: string, limit = 10): ZaloGroup[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _groups
      .filter(g => {
        const n = g.name.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return n.includes(q);
      })
      .slice(0, limit);
  },

  isFresh(): boolean {
    return _groups.length > 0 && Date.now() - _groupsTs < GROUPS_TTL_MS;
  },

  getAll(): ZaloGroup[] {
    return [..._groups];
  },

  stats(): { count: number } {
    return { count: _groups.length };
  },
};

// Load persisted friends/aliases/groups snapshot immediately on module load
_loadDirectoryCache();

// ── Sent message store (TG→Zalo direction) ────────────────────────────────────

export interface SentMsgInfo {
  /** Zalo msgId(s) returned by api.sendMessage / api.sendVoice.
   *  Có thể nhiều msgId khi gửi album (mỗi file là một tin Zalo riêng). */
  msgIds:     (string | number)[];
  /** Zalo conversation ID */
  zaloId:     string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

const _sentMap      = new Map<number, SentMsgInfo>(); // tgMsgId → info
const _sentByZaloId = new Map<string, number>();       // String(zaloMsgId) → tgMsgId

/** Insertion-order tracking for sentMap eviction (oldest first) */
const _sentKeyOrder: number[] = [];
const SENT_MAP_MAX = 5000;

/** zaloId values currently being sent by the bot (to handle echo race condition) */
const _pendingSendConvos = new Map<string, { count: number; markedAt: number }>();

/**
 * TG message IDs sent by our User-bot (kept as a fast echo filter alongside
 * full SentMsgInfo, and updated synchronously before tracked sends resolve).
 */
const _userBotEchoIds = new Set<number>();
const _userBotEchoOrder: number[] = [];
const USERBOT_ECHO_MAX = 5000;

/** Active User-bot sends keyed by Telegram topicId (prevents Bot API vs MTProto race). */
const _pendingUserBotByTopic = new Map<number, Set<Promise<unknown>>>();

export const sentMsgStore = {
  /** Record a message we sent from TG→Zalo. tgMsgId is the user's TG message. */
  save(tgMsgId: number, info: SentMsgInfo): void {
    // Evict oldest entry if at capacity (only count NEW tgMsgIds)
    if (!_sentMap.has(tgMsgId)) {
      _sentKeyOrder.push(tgMsgId);
      while (_sentKeyOrder.length > SENT_MAP_MAX) {
        const oldest = _sentKeyOrder.shift()!;
        const oldInfo = _sentMap.get(oldest);
        _sentMap.delete(oldest);
        if (oldInfo) {
          for (const mid of oldInfo.msgIds) {
            _sentByZaloId.delete(String(mid));
          }
        }
      }
    }
    const previous = _sentMap.get(tgMsgId);
    if (previous) {
      for (const mid of previous.msgIds) {
        const key = String(mid);
        if (_sentByZaloId.get(key) === tgMsgId) _sentByZaloId.delete(key);
      }
    }
    _sentMap.set(tgMsgId, info);
    for (const mid of info.msgIds) {
      _sentByZaloId.set(String(mid), tgMsgId);
    }
  },

  get(tgMsgId: number): SentMsgInfo | undefined {
    return _sentMap.get(tgMsgId);
  },

  /**
   * Reverse lookup: given a Zalo msgId we sent (TG→Zalo direction),
   * return the original TG message_id. Used so Zalo replies to our
   * sent messages chain correctly on the TG side.
   */
  getByZaloMsgId(zaloMsgId: string): number | undefined {
    return _sentByZaloId.get(zaloMsgId);
  },

  /**
   * Mark a conversation (zaloId) as currently being sent to by the bot.
   * Call BEFORE api.sendMessage() to avoid race condition where Zalo echoes
   * back the message before the HTTP response (and sentMsgStore.save) arrives.
   */
  markSending(zaloId: string): void {
    const current = _pendingSendConvos.get(zaloId);
    _pendingSendConvos.set(zaloId, {
      count: (current?.count ?? 0) + 1,
      markedAt: Date.now(),
    });
  },

  /** Call AFTER sentMsgStore.save() or on send error. */
  unmarkSending(zaloId: string): void {
    const current = _pendingSendConvos.get(zaloId);
    if (!current || current.count <= 1) {
      _pendingSendConvos.delete(zaloId);
      return;
    }
    _pendingSendConvos.set(zaloId, { ...current, count: current.count - 1 });
  },

  /**
   * Returns true if the bot is currently sending to this zaloId.
   * Used to suppress isSelf echo in the Zalo listener.
   * A long safety expiry prevents a leaked marker from surviving forever;
   * normal operations remove their reference in finally blocks.
   */
  isSendingTo(zaloId: string): boolean {
    const pending = _pendingSendConvos.get(zaloId);
    if (!pending) return false;
    if (Date.now() - pending.markedAt >= 10 * 60_000) {
      _pendingSendConvos.delete(zaloId);
      return false;
    }
    return pending.count > 0;
  },

  markUserBotEcho(tgMsgId: number): void {
    if (!_userBotEchoIds.has(tgMsgId)) {
      _userBotEchoIds.add(tgMsgId);
      _userBotEchoOrder.push(tgMsgId);
      while (_userBotEchoOrder.length > USERBOT_ECHO_MAX) {
        const oldest = _userBotEchoOrder.shift()!;
        _userBotEchoIds.delete(oldest);
      }
    }
  },

  isUserBotEcho(tgMsgId: number): boolean {
    return _userBotEchoIds.has(tgMsgId) || _sentMap.has(tgMsgId);
  },

  trackUserBotSend<T>(topicId: number, fn: () => Promise<T>): Promise<T> {
    let set = _pendingUserBotByTopic.get(topicId);
    if (!set) {
      set = new Set();
      _pendingUserBotByTopic.set(topicId, set);
    }
    let wrapped!: Promise<T>;
    wrapped = (async () => {
      try {
        return await fn();
      } finally {
        set.delete(wrapped);
        if (set.size === 0) _pendingUserBotByTopic.delete(topicId);
      }
    })();
    set.add(wrapped);
    return wrapped;
  },

  async waitForUserBotSends(topicId: number, tgMsgId?: number, maxWaitMs = 15_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      if (tgMsgId !== undefined && this.isUserBotEcho(tgMsgId)) return;
      const set = _pendingUserBotByTopic.get(topicId);
      if (!set || set.size === 0) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.race([...set]).catch(() => undefined),
        new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }),
      ]);
      if (timer) clearTimeout(timer);
    }
  },

  stats(): { entries: number } {
    return { entries: _sentMap.size };
  },
};

// ── Reaction summary store (Zalo→TG reaction aggregation) ────────────────────

export interface ReactionSummaryEntry {
  summaryTgMsgId: number | null;
  lastSentText: string;
  /** emoji → actor display name → count (Zalo lets one person drop the same
   *  icon multiple times; total is a real number, e.g. ❤️ ×3) */
  reactions: Record<string, Record<string, number>>;
  /** Optional UID → display name index so removals match even if display name changed. */
  actorNamesByUid?: Record<string, string>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

const _reactionSummaries = new Map<number, ReactionSummaryEntry>(); // tgMsgId → entry

export const reactionSummaryStore = {
  /** Add or update a reaction. Returns the entry for this tgMsgId. */
  upsert(tgMsgId: number, emoji: string, actorName: string, actorUid?: string): ReactionSummaryEntry {
    if (_reactionSummaries.size >= 500) {
      const toDelete: number[] = [];
      for (const [id, e] of _reactionSummaries) {
        if (e.debounceTimer === null && e.summaryTgMsgId !== null) toDelete.push(id);
        if (toDelete.length >= 250) break;
      }
      for (const id of toDelete) _reactionSummaries.delete(id);
    }
    let entry = _reactionSummaries.get(tgMsgId);
    if (!entry) {
      entry = { summaryTgMsgId: null, lastSentText: '', reactions: {}, debounceTimer: null };
      _reactionSummaries.set(tgMsgId, entry);
    }
    if (actorUid) {
      if (!entry.actorNamesByUid) entry.actorNamesByUid = {};
      entry.actorNamesByUid[actorUid] = actorName;
    }
    if (!entry.reactions[emoji]) entry.reactions[emoji] = {};
    entry.reactions[emoji]![actorName] = (entry.reactions[emoji]![actorName] ?? 0) + 1;
    return entry;
  },

  /** Remove all reactions belonging to an actor (when Zalo emits rIcon === ''). */
  removeActor(tgMsgId: number, actorName: string, actorUid?: string): ReactionSummaryEntry | undefined {
    const entry = _reactionSummaries.get(tgMsgId);
    if (!entry) return undefined;

    const candidateNames = new Set<string>([actorName]);
    const trackedName = actorUid ? entry.actorNamesByUid?.[actorUid] : undefined;
    if (trackedName) candidateNames.add(trackedName);

    for (const [emoji, actors] of Object.entries(entry.reactions)) {
      for (const name of candidateNames) {
        delete actors[name];
      }
      if (Object.keys(actors).length === 0) {
        delete entry.reactions[emoji];
      }
    }
    if (actorUid && entry.actorNamesByUid) {
      delete entry.actorNamesByUid[actorUid];
    }
    return entry;
  },

  clear(tgMsgId: number): void {
    const entry = _reactionSummaries.get(tgMsgId);
    if (entry?.debounceTimer) clearTimeout(entry.debounceTimer);
    _reactionSummaries.delete(tgMsgId);
  },

  setSummaryMsgId(tgMsgId: number, summaryMsgId: number): void {
    const entry = _reactionSummaries.get(tgMsgId);
    if (entry) entry.summaryTgMsgId = summaryMsgId;
  },

  stats(): { entries: number } {
    return { entries: _reactionSummaries.size };
  },

  buildText(entry: ReactionSummaryEntry): string {
    const parts: string[] = [];
    for (const [emoji, actors] of Object.entries(entry.reactions)) {
      const safeEmoji = escapeHtml(emoji);
      for (const [name, count] of Object.entries(actors)) {
        const actorHtml = `<b>${escapeHtml(truncate(name, 64))}</b>`;
        parts.push(count > 1 ? `${safeEmoji} ×${count} ${actorHtml}` : `${safeEmoji} ${actorHtml}`);
      }
    }
    return parts.length > 0 ? `<i>${parts.join('  ')}</i>` : '';
  },
};

const REACTION_ECHO_TTL_MS = 8_000;

interface PendingReactionEcho {
  count: number;
  ts: number;
}

function createReactionEchoTracker() {
  const pending = new Map<string, PendingReactionEcho>();

  function prune(now = Date.now()): void {
    for (const [key, entry] of pending.entries()) {
      if (now - entry.ts > REACTION_ECHO_TTL_MS) pending.delete(key);
    }
  }

  function decrement(key: string): void {
    const entry = pending.get(key);
    if (!entry) return;
    if (entry.count <= 1) {
      pending.delete(key);
      return;
    }
    pending.set(key, { ...entry, count: entry.count - 1 });
  }

  return {
    mark(key: string): void {
      const now = Date.now();
      prune(now);
      const existing = pending.get(key);
      pending.set(key, { count: (existing?.count ?? 0) + 1, ts: now });
    },

    consume(key: string): boolean {
      const now = Date.now();
      prune(now);
      const entry = pending.get(key);
      if (!entry) return false;
      decrement(key);
      return true;
    },

    cancel(key: string): void {
      prune();
      decrement(key);
    },
  };
}

const _zaloReactionEchoes = createReactionEchoTracker();
const _tgReactionEchoes = createReactionEchoTracker();

function reactionEchoKey(zaloId: string, targetMsgId: string, icon: string): string {
  return `${zaloId}::${targetMsgId}::${icon}`;
}

export function normalizeTgReactionEmoji(emoji: string): string {
  return emoji.replace(/\uFE0F/g, '').trim();
}

function tgReactionEchoKey(chatId: number, messageId: number, emoji: string): string {
  return `${chatId}::${messageId}::${normalizeTgReactionEmoji(emoji)}`;
}

export const reactionEchoStore = {
  mark(zaloId: string, targetMsgId: string, icon: string): void {
    _zaloReactionEchoes.mark(reactionEchoKey(zaloId, targetMsgId, icon));
  },

  consume(zaloId: string, targetMsgId: string, icon: string): boolean {
    return _zaloReactionEchoes.consume(reactionEchoKey(zaloId, targetMsgId, icon));
  },

  cancel(zaloId: string, targetMsgId: string, icon: string): void {
    _zaloReactionEchoes.cancel(reactionEchoKey(zaloId, targetMsgId, icon));
  },
};

export const tgReactionEchoStore = {
  mark(chatId: number, messageId: number, emoji: string): void {
    _tgReactionEchoes.mark(tgReactionEchoKey(chatId, messageId, emoji));
  },

  consume(chatId: number, messageId: number, emoji: string): boolean {
    return _tgReactionEchoes.consume(tgReactionEchoKey(chatId, messageId, emoji));
  },

  cancel(chatId: number, messageId: number, emoji: string): void {
    _tgReactionEchoes.cancel(tgReactionEchoKey(chatId, messageId, emoji));
  },
};

const REACTION_EVENT_DEDUPE_TTL_MS = 15_000;
const REACTION_EVENT_DEDUPE_MAX = 20_000;
const REACTION_ACTION_MAX = 50_000;
const _recentReactionEvents = new Map<string, number>();
const _seenReactionActions = new Set<string>();

/** Long-lived dedupe for reaction actionIds: unique per action, never expires. */
function markReactionAction(actionId: string): boolean {
  if (_seenReactionActions.has(actionId)) return true;
  if (_seenReactionActions.size >= REACTION_ACTION_MAX) {
    const oldest = _seenReactionActions.values().next().value as string | undefined;
    if (oldest !== undefined) _seenReactionActions.delete(oldest);
  }
  _seenReactionActions.add(actionId);
  return false;
}

function pruneRecentReactionEvents(now = Date.now()): void {
  for (const [key, ts] of _recentReactionEvents) {
    if (now - ts > REACTION_EVENT_DEDUPE_TTL_MS) _recentReactionEvents.delete(key);
  }
  while (_recentReactionEvents.size > REACTION_EVENT_DEDUPE_MAX) {
    const oldest = _recentReactionEvents.keys().next().value as string | undefined;
    if (!oldest) break;
    _recentReactionEvents.delete(oldest);
  }
}

function markRecentReactionEvent(key: string): boolean {
  const now = Date.now();
  pruneRecentReactionEvents(now);
  const seenAt = _recentReactionEvents.get(key);
  if (seenAt !== undefined && now - seenAt <= REACTION_EVENT_DEDUPE_TTL_MS) {
    return true;
  }
  _recentReactionEvents.set(key, now);
  return false;
}

function normalizeReactionName(input: string): string {
  return input.trim().normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
}

function normalizeReactionMsgIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map(id => id.trim()).filter(Boolean))).sort();
}

export const reactionEventDedupeStore = {
  isDuplicateZaloInbound(input: {
    zaloId: string;
    targetMsgIds: string[];
    icon: string;
    actorUid?: string;
    actorName?: string;
    actionId?: string;
  }): boolean {
    // Prefer the server-generated actionId: it is unique per reaction *action*,
    // so repeated identical taps (the same person dropping ❤️ several times)
    // are kept and counted, while re-emits/replays of the SAME action (even
    // long after the live event, e.g. reconnect catch-up) are deduped (issue
    // #65). The set never expires because an actionId can only occur once.
    if (input.actionId?.trim()) {
      return markReactionAction(input.actionId.trim());
    }
    const targetKey = normalizeReactionMsgIds(input.targetMsgIds).join('|');
    if (!targetKey) return false;
    const actorKey = input.actorUid?.trim()
      || (input.actorName ? normalizeReactionName(input.actorName) : '')
      || 'unknown';
    const key = `zalo-in::${input.zaloId.trim()}::${targetKey}::${input.icon.trim()}::${actorKey}`;
    return markRecentReactionEvent(key);
  },

  isDuplicateTgOutbound(input: {
    chatId: number;
    messageId: number;
    actorId: string;
    emoji: string;
  }): boolean {
    const key = `tg-out::${input.chatId}::${input.messageId}::${input.actorId.trim()}::${input.emoji.trim()}`;
    return markRecentReactionEvent(key);
  },

  stats(): { entries: number } {
    pruneRecentReactionEvents();
    return { entries: _recentReactionEvents.size };
  },
};

// ── TG media group buffer (TG→Zalo album sync) ────────────────────────────────

export interface MediaGroupItem {
  fileId:    string;
  media?:    FileLocation;
  fname:     string;
  fileSize?: number;
  caption?:  string;
  captionMentions?: Array<{ pos: number; uid: string; len: number }>;
  tgMsgId?:  number;
  isVideo?:  boolean;
  videoWidth?: number;
  videoHeight?: number;
  videoDuration?: number;
}

interface MediaGroupBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      MediaGroupItem[];
  topicId:    number;
  zaloId:     string;
  threadType: 0 | 1;
  replyToMsgId?: number;
}

const _mgBuffers = new Map<string, MediaGroupBuffer>();

export const mediaGroupStore = {
  /** Add a photo/video to an in-flight media group buffer. Returns the buffer. */
  add(
    groupId: string,
    item: MediaGroupItem,
    meta: Omit<MediaGroupBuffer, 'timer' | 'items'>,
    onFlush: (items: MediaGroupItem[], meta: Omit<MediaGroupBuffer, 'timer' | 'items'>) => void | Promise<void>,
  ): void {
    const flush = (buf: MediaGroupBuffer): void => {
      _mgBuffers.delete(groupId);
      void Promise.resolve(onFlush(buf.items, buf))
        .catch(err => console.error(`[mediaGroupStore] Flush failed (groupId=${groupId}):`, err));
    };
    // Video updates can arrive slightly after photo updates. A wider debounce
    // prevents one Telegram album from being split into multiple Zalo batches.
    const FLUSH_DELAY_MS = 1_000;
    const existing = _mgBuffers.get(groupId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      existing.timer = setTimeout(() => flush(existing), FLUSH_DELAY_MS);
    } else {
      const buf: MediaGroupBuffer = {
        ...meta,
        items: [item],
        timer: setTimeout(() => flush(buf), FLUSH_DELAY_MS),
      };
      _mgBuffers.set(groupId, buf);
    }
  },
};

// ── Zalo album buffer (Zalo→TG multi-photo) ────────────────────────────────────

interface ZaloAlbumItem {
  url:    string;
  fallbackUrls: string[];
  msgIds: string[];
  zaloQuote: ZaloQuoteData | undefined;
}

export interface TgSendBase {
  threadId: number;
  replyTo?: number;
  silent?: boolean;
}

interface ZaloAlbumBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      ZaloAlbumItem[];
  senderName: string;
  topicId:    number;
  tgBase:     TgSendBase;
  caption?:   string;
}

const _zaloAlbumBuffers = new Map<string, ZaloAlbumBuffer>(); // key = `${threadId}:${uidFrom}`

export const zaloAlbumStore = {
  add(
    key: string,
    url: string,
    msgIds: string[],
    caption: string | undefined,
    meta: Omit<ZaloAlbumBuffer, 'timer' | 'items' | 'caption'> & { zaloQuote: ZaloQuoteData | undefined },
    onFlush: (buf: Omit<ZaloAlbumBuffer, 'timer'>) => void | Promise<void>,
    _childnumber = 0,
    fallbackUrls: readonly string[] = [],
  ): void {
    const { zaloQuote, ...bufferMeta } = meta;
    const uniqueFallbackUrls = Array.from(new Set(
      fallbackUrls.map(candidate => candidate.trim()).filter(candidate => candidate && candidate !== url),
    ));
    const flush = (buf: ZaloAlbumBuffer): void => {
      _zaloAlbumBuffers.delete(key);
      void Promise.resolve(onFlush({
        items: buf.items,
        senderName: buf.senderName,
        topicId: buf.topicId,
        tgBase: buf.tgBase,
        caption: buf.caption,
      })).catch(err => console.error(`[zaloAlbumStore] Flush failed (key=${key}):`, err));
    };

    // `childnumber` is not reliable for DM albums (Zalo commonly emits 0 for
    // every image). Debounce by conversation+sender instead: photos arriving
    // close together become one album, while a pause starts a new batch.
    const FLUSH_DELAY_MS = 600;
    const existing = _zaloAlbumBuffers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      const incomingUrls = new Set([url, ...uniqueFallbackUrls]);
      const duplicateItem = existing.items.find(item =>
        [item.url, ...item.fallbackUrls].some(candidate => incomingUrls.has(candidate)));
      if (!duplicateItem) {
        existing.items.push({ url, fallbackUrls: uniqueFallbackUrls, msgIds: [...msgIds], zaloQuote });
      } else {
        console.log(`[zaloAlbumStore] Skipping duplicate URL in album buffer (key=${key}, items=${existing.items.length})`);
        duplicateItem.msgIds.push(...msgIds);
        duplicateItem.fallbackUrls = Array.from(new Set([
          ...duplicateItem.fallbackUrls,
          url,
          ...uniqueFallbackUrls,
        ].filter(candidate => candidate !== duplicateItem.url)));
      }
      if (!existing.caption && caption) existing.caption = caption;
      existing.timer = setTimeout(() => flush(existing), FLUSH_DELAY_MS);
    } else {
      const buf: ZaloAlbumBuffer = {
        ...bufferMeta,
        items: [{ url, fallbackUrls: uniqueFallbackUrls, msgIds: [...msgIds], zaloQuote }],
        caption,
        timer: setTimeout(() => flush(buf), FLUSH_DELAY_MS),
      };
      _zaloAlbumBuffers.set(key, buf);
    }
  },
};

// ── Poll store (Zalo ↔ TG native poll, persisted to disk) ─────────────────────

export interface PollEntry {
  pollId:           number;
  zaloGroupId:      string;
  tgPollMsgId:      number;    // TG message_id of the bot-owned clone poll
  tgOrigPollMsgId?: number;    // TG message_id of the user's original poll (to stopPoll on lock)
  tgPollUUID:       string;    // TG poll identifier from ctx.pollAnswer.poll_id
  tgScoreMsgId:     number;    // TG message_id of the editable vote-count text below
  tgThreadId:       number;    // Forum thread (topic) id
  options: {
    option_id: number;
    content:   string;
  }[];
}

const _pollFile = path.resolve(config.dataDir, 'polls.json.gz');

function _loadPolls(): void {
  if (!existsSync(_pollFile)) return;
  try {
    const buf = readFileSync(_pollFile);
    const raw = JSON.parse(gunzipSync(buf).toString('utf8')) as { entries: PollEntry[] };
    for (const entry of raw.entries ?? []) {
      _pollByZaloId.set(entry.pollId, entry);
      _pollByTgId.set(entry.tgPollMsgId, entry);
      _pollByUUID.set(entry.tgPollUUID, entry);
    }
    console.log(`[pollStore] Loaded ${raw.entries.length} polls from disk`);
  } catch (e) {
    console.warn('[pollStore] Failed to load polls:', e);
  }
}

let _pollPersistTimer: ReturnType<typeof setTimeout> | null = null;
function _schedulePollPersist(): void {
  if (_pollPersistTimer) return;
  _pollPersistTimer = setTimeout(() => {
    _pollPersistTimer = null;
    try {
      mkdirSync(path.dirname(_pollFile), { recursive: true });
      const entries: PollEntry[] = [];
      for (const e of _pollByZaloId.values()) entries.push(e);
      const tmp = _pollFile + '.tmp';
      writeFileSync(tmp, gzipSync(JSON.stringify({ entries }), { level: 9 }));
      renameSync(tmp, _pollFile);
    } catch (e) {
      console.warn('[pollStore] Failed to persist:', e);
    }
  }, 1500);
}

const _pollByZaloId = new Map<number, PollEntry>();       // pollId → entry
const _pollByTgId   = new Map<number, PollEntry>();       // tgPollMsgId → entry
const _pollByUUID   = new Map<string, PollEntry>();       // tgPollUUID → entry

// Load persisted polls on startup
_loadPolls();

export const pollStore = {
  save(entry: PollEntry): void {
    const previous = _pollByZaloId.get(entry.pollId);
    if (previous) {
      if (_pollByTgId.get(previous.tgPollMsgId) === previous) {
        _pollByTgId.delete(previous.tgPollMsgId);
      }
      if (_pollByUUID.get(previous.tgPollUUID) === previous) {
        _pollByUUID.delete(previous.tgPollUUID);
      }
    }
    _pollByZaloId.set(entry.pollId, entry);
    _pollByTgId.set(entry.tgPollMsgId, entry);
    _pollByUUID.set(entry.tgPollUUID, entry);
    _schedulePollPersist();
  },

  getByPollId(pollId: number): PollEntry | undefined {
    return _pollByZaloId.get(pollId);
  },

  getByTgMsgId(tgMsgId: number): PollEntry | undefined {
    return _pollByTgId.get(tgMsgId);
  },

  getByTgPollUUID(uuid: string): PollEntry | undefined {
    return _pollByUUID.get(uuid);
  },

  /** Update tgScoreMsgId after editing */
  updateScoreMsg(pollId: number, newMsgId: number): void {
    const e = _pollByZaloId.get(pollId);
    if (e) {
      e.tgScoreMsgId = newMsgId;
      _schedulePollPersist();
    }
  },
};
