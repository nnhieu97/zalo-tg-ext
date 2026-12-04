export const TG_MUTE_FOREVER = 2_147_483_647;
export const TG_MUTE_FOREVER_THRESHOLD = 2_000_000_000;
export const ZALO_MAX_TIMED_MUTE_SEC = 30 * 24 * 3600;
export const ZALO_MIN_TIMED_MUTE_SEC = 60;
export const ZALO_MUTE_DEFAULT_TTL_MS = 5_000;
export const ZALO_MUTE_MUTED_TTL_MS = 120_000;
export const ZALO_MUTE_RATE_LIMIT_COOLDOWN_MS = 60_000;

export interface ZaloMuteEntryLike {
  duration: number;
  startTime: number;
  systemTime?: number;
  currentTime?: number;
}

export interface PeerNotifySettingsLike {
  silent?: boolean;
  muteUntil?: number;
}

export interface NormalizedMuteState {
  isMuted: boolean;
  /** 0 = unmuted, TG_MUTE_FOREVER = forever, else Unix timestamp (seconds). */
  muteUntil: number;
}

export function normalizeTargetMuteUntil(
  target: boolean | number,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  if (target === false || target === 0) return 0;
  if (target === true) return TG_MUTE_FOREVER;
  if (!Number.isFinite(target) || target <= 0) return 0;
  if (target >= TG_MUTE_FOREVER_THRESHOLD) return TG_MUTE_FOREVER;
  if (target <= nowSec) return 0;
  return Math.floor(target);
}

export function normalizePeerNotifyMute(
  settings: PeerNotifySettingsLike | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): NormalizedMuteState {
  if (!settings) return { isMuted: false, muteUntil: 0 };

  if (settings.muteUntil !== undefined && settings.muteUntil > nowSec) {
    const muteUntil = settings.muteUntil >= TG_MUTE_FOREVER_THRESHOLD
      ? TG_MUTE_FOREVER
      : Math.floor(settings.muteUntil);
    return { isMuted: true, muteUntil };
  }

  // A positive muteUntil in the past means a timed mute has expired,
  // even if Telegram left `silent: true` attached.
  if (settings.muteUntil !== undefined && settings.muteUntil > 0 && settings.muteUntil <= nowSec) {
    return { isMuted: false, muteUntil: 0 };
  }

  if (settings.silent === true) {
    return { isMuted: true, muteUntil: TG_MUTE_FOREVER };
  }

  return { isMuted: false, muteUntil: 0 };
}

export function isSameMuteState(
  aMuteUntil: number,
  bMuteUntil: number,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const a = normalizeTargetMuteUntil(aMuteUntil, nowSec);
  const b = normalizeTargetMuteUntil(bMuteUntil, nowSec);
  if (a === 0 && b === 0) return true;
  if (a >= TG_MUTE_FOREVER_THRESHOLD && b >= TG_MUTE_FOREVER_THRESHOLD) return true;
  if (a > 0 && b > 0) return Math.abs(a - b) <= 15;
  return false;
}

/**
 * Convert a Zalo mute entry into a local Telegram-compatible `muteUntil` timestamp
 * (0 = not muted, TG_MUTE_FOREVER = permanent, else local Unix expiry in seconds).
 * Uses remaining duration relative to Zalo's clock to avoid clock-skew mismatches.
 */
export function getZaloMuteExpiresAt(
  entry: ZaloMuteEntryLike,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  if (entry.duration === -1) return TG_MUTE_FOREVER;
  if (entry.duration <= 0) return 0;

  const zaloNow = entry.currentTime ?? entry.systemTime ?? nowSec;
  const remaining = (entry.startTime + entry.duration) - zaloNow;
  if (remaining <= 0) return 0;
  return Math.floor(nowSec + remaining);
}

export function telegramMuteToZaloSpec(
  isMuted: boolean,
  muteUntil: number,
  nowSec = Math.floor(Date.now() / 1000),
): { action: 'mute' | 'unmute'; duration: number } {
  if (!isMuted || muteUntil <= 0) {
    return { action: 'unmute', duration: -1 };
  }
  if (muteUntil >= TG_MUTE_FOREVER_THRESHOLD) {
    return { action: 'mute', duration: -1 };
  }
  const remaining = Math.round(muteUntil - nowSec);
  if (remaining <= 0) {
    return { action: 'unmute', duration: -1 };
  }
  if (remaining > ZALO_MAX_TIMED_MUTE_SEC) {
    return { action: 'mute', duration: -1 };
  }
  return {
    action: 'mute',
    duration: Math.max(ZALO_MIN_TIMED_MUTE_SEC, remaining),
  };
}

export interface ZaloMuteSnapshot {
  groups: Map<string, number>;
  peers: Map<string, number>;
  startedAtMs: number;
}

export interface ZaloMuteThreadHint {
  threadId: string;
  type: 0 | 1;
}

export interface ZaloMuteStateCacheOptions {
  defaultTtlMs?: number;
  mutedThreadTtlMs?: number;
  rateLimitCooldownMs?: number;
  now?: () => number;
  onFetchError?: (err: unknown, info: { usedCached: boolean; isRateLimited: boolean }) => void;
}

export function isZaloRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === -69 || code === '-69';
}

export function getMuteUntilFromSnapshot(
  snapshot: Pick<ZaloMuteSnapshot, 'groups' | 'peers'>,
  threadId: string,
  type: 0 | 1,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  const raw = (type === 1 ? snapshot.groups : snapshot.peers).get(threadId) ?? 0;
  if (raw <= 0) return 0;
  if (raw < TG_MUTE_FOREVER_THRESHOLD && raw <= nowSec) return 0;
  return raw;
}

/**
 * Cache + singleflight coordinator for Zalo's `getMute()` endpoint:
 * - Coalesces concurrent callers so only one `getMute()` request runs at a time.
 * - Uses 5s TTL for active/unmuted threads and 120s TTL for already-muted threads.
 * - Applies a 60s cooldown on Zalo rate-limit (`code: -69`) and falls back to the
 *   existing snapshot instead of clearing mute states on transient API failures.
 */
export function createZaloMuteStateCache(options: ZaloMuteStateCacheOptions = {}) {
  const defaultTtlMs = options.defaultTtlMs ?? ZALO_MUTE_DEFAULT_TTL_MS;
  const mutedThreadTtlMs = options.mutedThreadTtlMs ?? ZALO_MUTE_MUTED_TTL_MS;
  const rateLimitCooldownMs = options.rateLimitCooldownMs ?? ZALO_MUTE_RATE_LIMIT_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());

  let snapshot: ZaloMuteSnapshot | null = null;
  let pendingFetch: Promise<ZaloMuteSnapshot> | null = null;
  let cooldownUntilMs = 0;

  const emptySnapshot = (startedAtMs: number): ZaloMuteSnapshot => ({
    groups: new Map(),
    peers: new Map(),
    startedAtMs,
  });

  const runFetch = (
    fetcher: () => Promise<Pick<ZaloMuteSnapshot, 'groups' | 'peers'>>,
    rethrowOnError: boolean,
  ): Promise<ZaloMuteSnapshot> => {
    if (pendingFetch) return pendingFetch;

    const startedAtMs = now();
    const promise = (async (): Promise<ZaloMuteSnapshot> => {
      try {
        const fresh = await fetcher();
        snapshot = {
          groups: fresh.groups,
          peers: fresh.peers,
          startedAtMs,
        };
        cooldownUntilMs = 0;
        return snapshot;
      } catch (err) {
        const isRateLimited = isZaloRateLimitError(err);
        if (isRateLimited) {
          cooldownUntilMs = now() + rateLimitCooldownMs;
        }
        options.onFetchError?.(err, { usedCached: snapshot !== null, isRateLimited });
        if (rethrowOnError) throw err;
        return snapshot ?? emptySnapshot(startedAtMs);
      } finally {
        pendingFetch = null;
      }
    })();

    pendingFetch = promise;
    return promise;
  };

  return {
    getState(
      fetcher: () => Promise<Pick<ZaloMuteSnapshot, 'groups' | 'peers'>>,
      threadHint?: ZaloMuteThreadHint,
    ): Promise<ZaloMuteSnapshot> {
      if (pendingFetch) return pendingFetch;

      const nowMs = now();
      if (snapshot) {
        const isMutedThread = threadHint
          ? getMuteUntilFromSnapshot(snapshot, threadHint.threadId, threadHint.type, Math.floor(nowMs / 1000)) > 0
          : false;
        const ttlMs = isMutedThread ? mutedThreadTtlMs : defaultTtlMs;
        if (nowMs - snapshot.startedAtMs < ttlMs || nowMs < cooldownUntilMs) {
          return Promise.resolve(snapshot);
        }
      } else if (nowMs < cooldownUntilMs) {
        return Promise.resolve(emptySnapshot(nowMs));
      }

      return runFetch(fetcher, false);
    },

    refresh(fetcher: () => Promise<Pick<ZaloMuteSnapshot, 'groups' | 'peers'>>): Promise<ZaloMuteSnapshot> {
      return runFetch(fetcher, true);
    },

    invalidate(threadHint?: ZaloMuteThreadHint, muteUntil?: number): void {
      if (!snapshot) return;
      if (threadHint && muteUntil !== undefined) {
        const targetMap = threadHint.type === 1 ? snapshot.groups : snapshot.peers;
        if (muteUntil > 0) targetMap.set(threadHint.threadId, muteUntil);
        else targetMap.delete(threadHint.threadId);
      }
      // Force the next lookup to refresh from Zalo while preserving existing mute
      // entries as a fallback in case the refresh hits rate-limit (-69).
      snapshot.startedAtMs = 0;
    },

    getCooldownRemainingMs(): number {
      return Math.max(0, cooldownUntilMs - now());
    },

    peek(): ZaloMuteSnapshot | null {
      return snapshot;
    },
  };
}
