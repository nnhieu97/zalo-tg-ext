import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR = path.join(os.tmpdir(), `zalo-tg-undo-test-${process.pid}-${Date.now()}`);

const {
  extractAdminDeleteTargetMsgIds,
  extractUndoTargetMsgIds,
  isUndoMessagePayload,
} = await import('../src/zalo/undo.js');
const {
  msgStore,
  pendingAdminDeleteStore,
  pendingUndoStore,
  recallNotifiedStore,
  setOnMsgMapped,
} = await import('../src/store.js');

type Quote = Parameters<typeof msgStore.save>[2];
function makeQuote(id: string, cliMsgId = `${id}-cli`, zaloId = 'thread-1', threadType: 0 | 1 = 1): Quote {
  return {
    msgId: id,
    cliMsgId,
    uidFrom: 'user-1',
    ts: '1798276332406',
    msgType: 'chat.photo',
    content: {},
    ttl: 0,
    zaloId,
    threadType,
  };
}

test('extractUndoTargetMsgIds extracts globalMsgId and cliMsgId in order and skips zeros', () => {
  assert.deepEqual(
    extractUndoTargetMsgIds({ content: { globalMsgId: 8641515820164, cliMsgId: 1798276330888, deleteMsg: 1 } }),
    ['8641515820164', '1798276330888'],
  );
  assert.deepEqual(
    extractUndoTargetMsgIds({ content: { globalMsgId: 0, cliMsgId: '1798276330888', deleteMsg: 1 } }),
    ['1798276330888'],
  );
  assert.deepEqual(
    extractUndoTargetMsgIds({ content: '{"globalMsgId": "111", "cliMsgId": "111", "deleteMsg": 1}' }),
    ['111'],
  );
  assert.deepEqual(extractUndoTargetMsgIds({ content: { globalMsgId: 0, cliMsgId: '0' } }), []);
  assert.deepEqual(extractUndoTargetMsgIds(null), []);
});

test('isUndoMessagePayload detects live and stringified undo payloads while ignoring chat.delete arrays and normal text', () => {
  assert.equal(isUndoMessagePayload({ content: { globalMsgId: 1, cliMsgId: 2, deleteMsg: 1 } }), true);
  assert.equal(isUndoMessagePayload({ content: '{"globalMsgId":1,"deleteMsg":1}' }), true);
  assert.equal(isUndoMessagePayload({ content: '[{"globalDelMsgId":1}]' }), false);
  assert.equal(isUndoMessagePayload({ content: [{ globalDelMsgId: 1 }] }), false);
  assert.equal(isUndoMessagePayload({ content: 'hello world' }), false);
  assert.equal(isUndoMessagePayload(undefined), false);
});

test('pendingUndoStore + setOnMsgMapped triggers deferred recall exactly once when msgStore.save completes', () => {
  pendingUndoStore.clear();
  const events: Array<{ tgMsgId: number; matched: string[]; topicId: number | undefined }> = [];

  setOnMsgMapped((tgMsgId, mappedIds) => {
    const pending = pendingUndoStore.consume(mappedIds);
    if (!pending) return;
    events.push({ tgMsgId, matched: pending.zaloMsgIds, topicId: pending.topicId });
  });

  try {
    const now = Date.now();
    pendingUndoStore.stash({
      zaloMsgIds: ['8641515820164', '1798276330888'],
      zaloId: '3329629595018301355',
      threadType: 0,
      topicId: 15,
    }, now);
    assert.equal(pendingUndoStore.stats().entries, 1);

    // Delayed msgStore.save arrives with the same cliMsgId/globalMsgId after photo upload completes
    msgStore.save(25961, ['8641515820164', '1798276330888'], makeQuote('8641515820164', '1798276330888', '3329629595018301355', 0));

    assert.deepEqual(events, [{
      tgMsgId: 25961,
      matched: ['8641515820164', '1798276330888'],
      topicId: 15,
    }]);
    assert.equal(pendingUndoStore.stats().entries, 0);

    // Second save with one of the IDs does not re-trigger
    msgStore.save(25961, ['1798276330888'], makeQuote('8641515820164', '1798276330888', '3329629595018301355', 0));
    assert.equal(events.length, 1);
  } finally {
    setOnMsgMapped(null);
    pendingUndoStore.clear();
  }
});

test('pendingUndoStore expires entries older than TTL', () => {
  pendingUndoStore.clear();
  pendingUndoStore.stash({
    zaloMsgIds: ['expired-global', 'expired-cli'],
    zaloId: 'group-1',
    threadType: 1,
    topicId: 1919,
  }, 10_000);

  assert.equal(pendingUndoStore.consume(['expired-cli'], 10_000 + 120_001), undefined);
  assert.equal(pendingUndoStore.stats().entries, 0);
});

test('recallNotifiedStore tracks has/markIfFirst/unmark consistently', () => {
  assert.equal(recallNotifiedStore.has('u-1'), false);
  assert.equal(recallNotifiedStore.markIfFirst('u-1'), true);
  assert.equal(recallNotifiedStore.has('u-1'), true);
  assert.equal(recallNotifiedStore.markIfFirst('u-1'), false);
  recallNotifiedStore.unmark('u-1');
  assert.equal(recallNotifiedStore.has('u-1'), false);
});

test('extractAdminDeleteTargetMsgIds filters local deleteChat and deduplicates candidate IDs', () => {
  assert.deepEqual(
    extractAdminDeleteTargetMsgIds(
      { globalDelMsgId: '0', clientDelMsgId: '123', destId: 'dm-1' },
      0,
      'dm-1',
    ),
    [],
  );
  assert.deepEqual(
    extractAdminDeleteTargetMsgIds(
      { globalDelMsgId: '0', clientDelMsgId: '123', destId: 'group-1' },
      1,
      'group-1',
    ),
    [],
  );
  assert.deepEqual(
    extractAdminDeleteTargetMsgIds(
      { globalDelMsgId: '999', clientDelMsgId: '123', destId: '999' },
      1,
      'group-1',
    ),
    ['999', '123'],
  );
});

test('pendingAdminDeleteStore + setOnMsgMapped delivers deferred admin delete once', () => {
  pendingAdminDeleteStore.clear();
  const events: Array<{ tgMsgId: number; actorName: string; silent: boolean }> = [];

  setOnMsgMapped((tgMsgId, mappedIds) => {
    const pendingDel = pendingAdminDeleteStore.consume(mappedIds);
    if (!pendingDel) return;
    events.push({ tgMsgId, actorName: pendingDel.actorName, silent: pendingDel.silent });
  });

  try {
    pendingAdminDeleteStore.stash({
      zaloMsgIds: ['g-del-1', 'c-del-1'],
      zaloId: 'group-1',
      threadType: 1,
      topicId: 1919,
      actorName: 'Trưởng nhóm',
      silent: true,
    }, Date.now());
    assert.equal(pendingAdminDeleteStore.stats().entries, 1);

    msgStore.save(26001, ['g-del-1', 'c-del-1'], makeQuote('g-del-1', 'c-del-1', 'group-1', 1));
    assert.deepEqual(events, [{ tgMsgId: 26001, actorName: 'Trưởng nhóm', silent: true }]);
    assert.equal(pendingAdminDeleteStore.stats().entries, 0);
  } finally {
    setOnMsgMapped(null);
    pendingAdminDeleteStore.clear();
  }
});
