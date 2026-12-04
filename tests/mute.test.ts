import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TG_MUTE_FOREVER,
  createZaloMuteStateCache,
  getMuteUntilFromSnapshot,
  getZaloMuteExpiresAt,
  isSameMuteState,
  normalizePeerNotifyMute,
  normalizeTargetMuteUntil,
  telegramMuteToZaloSpec,
} from '../src/utils/mute.js';

test('normalizePeerNotifyMute handles unmuted, timed, silent and forever states', () => {
  const now = 1_700_000_000;
  assert.deepEqual(normalizePeerNotifyMute(undefined, now), { isMuted: false, muteUntil: 0 });
  assert.deepEqual(normalizePeerNotifyMute({ muteUntil: 0 }, now), { isMuted: false, muteUntil: 0 });
  assert.deepEqual(normalizePeerNotifyMute({ muteUntil: now - 10 }, now), { isMuted: false, muteUntil: 0 });
  assert.deepEqual(normalizePeerNotifyMute({ silent: true, muteUntil: now - 10 }, now), { isMuted: false, muteUntil: 0 });
  assert.deepEqual(normalizePeerNotifyMute({ silent: false, muteUntil: 0 }, now), { isMuted: false, muteUntil: 0 });

  assert.deepEqual(normalizePeerNotifyMute({ silent: true }, now), { isMuted: true, muteUntil: TG_MUTE_FOREVER });
  assert.deepEqual(normalizePeerNotifyMute({ muteUntil: now + 3600 }, now), { isMuted: true, muteUntil: now + 3600 });
  assert.deepEqual(normalizePeerNotifyMute({ muteUntil: 2_147_483_647 }, now), { isMuted: true, muteUntil: TG_MUTE_FOREVER });
});

test('getZaloMuteExpiresAt adjusts for server clock and rejects expired entries', () => {
  const localNow = 1_700_000_000;
  assert.equal(getZaloMuteExpiresAt({ duration: -1, startTime: 1_000 }, localNow), TG_MUTE_FOREVER);
  assert.equal(getZaloMuteExpiresAt({ duration: 0, startTime: 1_000 }, localNow), 0);

  // Server clock is 50s ahead of local clock, 3600s mute started 600s ago -> 3000s remaining
  assert.equal(
    getZaloMuteExpiresAt({ duration: 3600, startTime: localNow + 50 - 600, currentTime: localNow + 50 }, localNow),
    localNow + 3000,
  );

  // Already expired on server
  assert.equal(
    getZaloMuteExpiresAt({ duration: 3600, startTime: localNow - 4000, currentTime: localNow }, localNow),
    0,
  );
});

test('telegramMuteToZaloSpec maps forever, timed, clamped and unmute accurately', () => {
  const now = 1_700_000_000;
  assert.deepEqual(telegramMuteToZaloSpec(false, 0, now), { action: 'unmute', duration: -1 });
  assert.deepEqual(telegramMuteToZaloSpec(true, now - 1, now), { action: 'unmute', duration: -1 });
  assert.deepEqual(telegramMuteToZaloSpec(true, TG_MUTE_FOREVER, now), { action: 'mute', duration: -1 });
  assert.deepEqual(telegramMuteToZaloSpec(true, now + 7200, now), { action: 'mute', duration: 7200 });
  // Very short mute clamps to 60s minimum
  assert.deepEqual(telegramMuteToZaloSpec(true, now + 15, now), { action: 'mute', duration: 60 });
  // Very long mute (> 30 days) falls back to forever (-1)
  assert.deepEqual(telegramMuteToZaloSpec(true, now + 60 * 24 * 3600, now), { action: 'mute', duration: -1 });
});

test('isSameMuteState compares unmuted, forever and timed within tolerance', () => {
  const now = 1_700_000_000;
  assert.equal(isSameMuteState(0, 0, now), true);
  assert.equal(isSameMuteState(now - 5, 0, now), true);
  assert.equal(isSameMuteState(TG_MUTE_FOREVER, 2_050_000_000, now), true);
  assert.equal(isSameMuteState(now + 3600, now + 3605, now), true);
  assert.equal(isSameMuteState(now + 3600, now + 14400, now), false);
  assert.equal(isSameMuteState(now + 3600, 0, now), false);
  assert.equal(normalizeTargetMuteUntil(true, now), TG_MUTE_FOREVER);
});

test('createZaloMuteStateCache coalesces concurrent fetches and enforces 5s/120s TTLs', async () => {
  let currentMs = 1_700_000_000_000;
  let fetchCount = 0;
  let releaseFetch!: () => void;

  const cache = createZaloMuteStateCache({
    now: () => currentMs,
  });

  const fetcher = () => {
    fetchCount++;
    return new Promise<{ groups: Map<string, number>; peers: Map<string, number> }>((resolve) => {
      releaseFetch = () => {
        currentMs += 200; // simulate 200ms network round-trip
        resolve({
          groups: new Map([['muted-group', TG_MUTE_FOREVER]]),
          peers: new Map(),
        });
      };
    });
  };

  // Two concurrent callers share one in-flight request
  const p1 = cache.getState(fetcher, { threadId: 'active-peer', type: 0 });
  const p2 = cache.getState(fetcher, { threadId: 'muted-group', type: 1 });
  assert.equal(fetchCount, 1);
  releaseFetch();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(s1, s2);
  assert.equal(getMuteUntilFromSnapshot(s2, 'muted-group', 1, Math.floor(currentMs / 1000)), TG_MUTE_FOREVER);

  // Within 5s from fetch start -> still cached even for unmuted peer
  currentMs = 1_700_000_004_900;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map(), peers: new Map() };
  }, { threadId: 'active-peer', type: 0 });
  assert.equal(fetchCount, 1);

  // At 6s (>5s): muted group uses 120s TTL so it does NOT call getMute()
  currentMs = 1_700_000_006_000;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map(), peers: new Map() };
  }, { threadId: 'muted-group', type: 1 });
  assert.equal(fetchCount, 1);

  // At 6s (>5s): active unmuted peer DOES refresh getMute()
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map([['muted-group', TG_MUTE_FOREVER]]), peers: new Map() };
  }, { threadId: 'active-peer', type: 0 });
  assert.equal(fetchCount, 2);

  // At 126s from second fetch start (>=120s): muted group refreshes too
  currentMs = 1_700_000_126_000;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map(), peers: new Map() };
  }, { threadId: 'muted-group', type: 1 });
  assert.equal(fetchCount, 3);
});

test('createZaloMuteStateCache keeps existing mute state and backs off 60s on code -69', async () => {
  let currentMs = 1_700_000_000_000;
  let fetchCount = 0;
  const errors: Array<{ usedCached: boolean; isRateLimited: boolean }> = [];

  const cache = createZaloMuteStateCache({
    now: () => currentMs,
    onFetchError: (_err, info) => errors.push(info),
  });

  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map([['g1', TG_MUTE_FOREVER]]), peers: new Map() };
  }, { threadId: 'p1', type: 0 });
  assert.equal(fetchCount, 1);

  // Past 5s TTL, hit Zalo rate limit (-69)
  currentMs += 6_000;
  const fallback = await cache.getState(async () => {
    fetchCount++;
    const err = new Error('Retry limit') as Error & { code: number };
    err.code = -69;
    throw err;
  }, { threadId: 'p1', type: 0 });

  assert.equal(fetchCount, 2);
  assert.deepEqual(errors, [{ usedCached: true, isRateLimited: true }]);
  // Existing muted state is preserved instead of returning empty
  assert.equal(fallback.groups.get('g1'), TG_MUTE_FOREVER);
  assert.equal(cache.getCooldownRemainingMs(), 60_000);

  // During 60s cooldown, unmuted threads do not hammer getMute()
  currentMs += 30_000;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map(), peers: new Map() };
  }, { threadId: 'p1', type: 0 });
  assert.equal(fetchCount, 2);

  // After 60s cooldown, succeeds and returns to 5s TTL
  currentMs += 30_000;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map([['g1', TG_MUTE_FOREVER]]), peers: new Map() };
  }, { threadId: 'p1', type: 0 });
  assert.equal(fetchCount, 3);
  assert.equal(cache.getCooldownRemainingMs(), 0);

  // After 5s again, fetches normally (not stuck in 60s cooldown)
  currentMs += 5_000;
  await cache.getState(async () => {
    fetchCount++;
    return { groups: new Map([['g1', TG_MUTE_FOREVER]]), peers: new Map() };
  }, { threadId: 'p1', type: 0 });
  assert.equal(fetchCount, 4);
});

test('createZaloMuteStateCache invalidate forces next refresh while preserving fallback', async () => {
  let currentMs = 1_700_000_000_000;
  const cache = createZaloMuteStateCache({ now: () => currentMs });

  await cache.getState(async () => ({
    groups: new Map([['g1', TG_MUTE_FOREVER]]),
    peers: new Map(),
  }));

  cache.invalidate({ threadId: 'g2', type: 1 }, TG_MUTE_FOREVER);
  assert.equal(cache.peek()?.groups.get('g1'), TG_MUTE_FOREVER);
  assert.equal(cache.peek()?.groups.get('g2'), TG_MUTE_FOREVER);

  // Next lookup hits fetcher even within 5s, and preserves updated snapshot if it errors
  currentMs += 1_000;
  let called = false;
  const state = await cache.getState(async () => {
    called = true;
    throw Object.assign(new Error('Retry limit'), { code: -69 });
  }, { threadId: 'g2', type: 1 });
  assert.equal(called, true);
  assert.equal(state.groups.get('g2'), TG_MUTE_FOREVER);
});
