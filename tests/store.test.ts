import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR = path.join(os.tmpdir(), `zalo-tg-store-test-${process.pid}-${Date.now()}`);

const { config } = await import('../src/config.js');
const {
  aliasCache,
  friendsCache,
  groupsCache,
  msgStore,
  pollStore,
  reactionEchoStore,
  reactionEventDedupeStore,
  reactionSummaryStore,
  recallNotifiedStore,
  sentMsgStore,
  setOnTopicsPersisted,
  store,
  tgReactionEchoStore,
  userCache,
  validateTopicsJson,
} = await import('../src/store.js');

type Quote = Parameters<typeof msgStore.save>[2];
function quote(id: string, zaloId = 'thread-a', threadType: 0 | 1 = 0): Quote {
  return {
    msgId: id,
    cliMsgId: `${id}-cli`,
    uidFrom: 'user-a',
    ts: '1',
    msgType: 'webchat',
    content: 'hello',
    ttl: 0,
    zaloId,
    threadType,
  };
}

test('topic store keeps topic and Zalo indexes one-to-one', () => {
  store.set({ topicId: 9101, zaloId: 'za', type: 0, name: 'A' });
  store.set({ topicId: 9101, zaloId: 'zb', type: 0, name: 'B' });
  assert.equal(store.getTopicByZalo('za', 0), undefined);
  assert.equal(store.getTopicByZalo('zb', 0), 9101);

  store.set({ topicId: 9102, zaloId: 'zb', type: 0, name: 'B2' });
  assert.equal(store.getEntryByTopic(9101), undefined);
  assert.equal(store.getEntryByTopic(9102)?.name, 'B2');
});

test('topic store updates names and removes both directions', () => {
  store.set({ topicId: 9103, zaloId: 'group-x', type: 1, name: 'Old' });
  store.updateName(9103, 'New');
  assert.equal(store.getEntryByTopic(9103)?.name, 'New');
  assert.equal(store.remove(9103)?.zaloId, 'group-x');
  assert.equal(store.getEntryByTopic(9103), undefined);
  assert.equal(store.getTopicByZalo('group-x', 1), undefined);
});

test('topic store reload recovers from malformed JSON without throwing', async () => {
  const topicsPath = path.join(config.dataDir, 'topics.json');
  await mkdir(path.dirname(topicsPath), { recursive: true });
  await writeFile(topicsPath, '{broken', 'utf8');
  store.reload();
  assert.deepEqual(store.all(), []);
});

test('msgStore ignores sentinel IDs and deduplicates input IDs', () => {
  const before = msgStore.stats();
  msgStore.save(9201, ['0', '', 'm-9201', 'm-9201'], quote('m-9201'));
  const after = msgStore.stats();
  assert.equal(msgStore.getTgMsgId('0'), undefined);
  assert.equal(msgStore.getTgMsgId('m-9201'), 9201);
  assert.equal(after.cacheSize, before.cacheSize + 1);
  assert.equal(after.keyOrderLen, before.keyOrderLen + 1);
});

test('msgStore remapping moves reference ownership and removes orphan quote', () => {
  msgStore.save(9202, ['shared-remap'], quote('old'));
  msgStore.save(9203, ['shared-remap'], quote('new'));
  assert.equal(msgStore.getTgMsgId('shared-remap'), 9203);
  assert.equal(msgStore.getQuote(9202), undefined);
  assert.equal(msgStore.getQuote(9203)?.msgId, 'new');
});

test('msgStore patches echo metadata without losing thread identity', () => {
  msgStore.save(9204, ['echo-id'], quote('placeholder', 'group-echo', 1));
  msgStore.updateQuoteFromEcho(9204, {
    msgId: 'real-id',
    cliMsgId: 'real-cli',
    msgType: 'chat.photo',
    content: { href: 'https://x' },
  });
  assert.deepEqual(msgStore.getQuote(9204), {
    ...quote('placeholder', 'group-echo', 1),
    msgId: 'real-id',
    cliMsgId: 'real-cli',
    msgType: 'chat.photo',
    content: { href: 'https://x' },
  });
});

test('msgStore merges stashed self-echo cliMsgId when WebSocket echo beats sendMessage response', () => {
  msgStore.stashPendingSelfEcho(['fast-echo-1'], {
    msgId: 'fast-echo-1',
    cliMsgId: 'cli-fast-1',
    msgType: 'webchat',
    content: 'hello',
  });
  msgStore.save(9205, ['fast-echo-1'], {
    ...quote('fast-echo-1', 'dm-fast', 0),
    cliMsgId: '',
  });
  assert.equal(msgStore.getQuote(9205)?.cliMsgId, 'cli-fast-1');
  assert.equal(msgStore.getQuote(9205)?.content, 'hello');
});

test('userCache resolves names case- and diacritic-insensitively', () => {
  userCache.save('u-store-1', 'Đặng Mỹ Linh');
  assert.equal(userCache.resolveByName('dang my linh'), 'u-store-1');
  assert.equal(userCache.resolveByName('ĐẶNG   MỸ LINH'), 'u-store-1');
});

test('userCache removes stale global reverse lookup after rename', () => {
  userCache.save('u-store-2', 'Tên Cũ');
  userCache.save('u-store-2', 'Tên Mới');
  assert.equal(userCache.resolveByName('Tên Cũ'), undefined);
  assert.equal(userCache.resolveByName('Tên Mới'), 'u-store-2');
});

test('userCache removes stale group-scoped reverse lookup after rename', () => {
  userCache.save('u-store-3', 'Tên toàn cục');
  userCache.saveForGroup('u-store-3', 'Biệt danh cũ', 'g-store');
  userCache.saveForGroup('u-store-3', 'Biệt danh mới', 'g-store');
  assert.equal(userCache.resolveByNameInGroup('Biệt danh cũ', 'g-store'), undefined);
  assert.equal(userCache.resolveByNameInGroup('Biệt danh mới', 'g-store'), 'u-store-3');
  assert.equal(userCache.getNameInGroup('u-store-3', 'g-store'), 'Biệt danh mới');
});

test('group-scoped names do not overwrite an existing contact-book name', () => {
  userCache.save('u-store-4', 'Tên danh bạ');
  userCache.saveForGroup('u-store-4', 'Tên trong nhóm', 'g-store-2');
  assert.equal(userCache.getName('u-store-4'), 'Tên danh bạ');
  assert.equal(userCache.getNameInGroup('u-store-4', 'g-store-2'), 'Tên trong nhóm');
});

test('aliasCache removes stale reverse lookup when an alias changes', () => {
  aliasCache.merge([{ userId: 'alias-u', alias: 'Alias Cũ' }]);
  aliasCache.merge([{ userId: 'alias-u', alias: 'Alias Mới' }]);
  assert.equal(aliasCache.resolveByAlias('Alias Cũ'), undefined);
  assert.equal(aliasCache.resolveByAlias('alias moi'), 'alias-u');
  assert.equal(aliasCache.label('alias-u', 'Tên thật'), 'Alias Mới (Tên thật)');
});

test('friendsCache searches aliases and real names without diacritics', () => {
  friendsCache.set([
    { userId: 'f1', displayName: 'Nguyễn Văn A', alias: 'Anh Cả' },
    { userId: 'f2', displayName: 'Trần Thị B' },
  ]);
  assert.equal(friendsCache.search('anh ca')[0]?.userId, 'f1');
  assert.equal(friendsCache.search('tran thi')[0]?.userId, 'f2');
  assert.equal(friendsCache.get('f2')?.displayName, 'Trần Thị B');
  assert.equal(friendsCache.isFresh(), true);
});

test('groupsCache searches names without diacritics and respects limit', () => {
  groupsCache.set([
    { groupId: 'g1', name: 'Nhóm Một', totalMember: 2 },
    { groupId: 'g2', name: 'Nhóm Hai', totalMember: 3 },
  ]);
  assert.deepEqual(groupsCache.search('nhom', 1).map(g => g.groupId), ['g1']);
  assert.equal(groupsCache.isFresh(), true);
});

test('sentMsgStore clears stale reverse IDs when an entry is replaced', () => {
  sentMsgStore.save(9301, { msgIds: ['z-old'], zaloId: 'peer', threadType: 0 });
  sentMsgStore.save(9301, { msgIds: ['z-new'], zaloId: 'peer', threadType: 0 });
  assert.equal(sentMsgStore.getByZaloMsgId('z-old'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('z-new'), 9301);
});

test('sentMsgStore reference-counts concurrent in-flight sends', () => {
  sentMsgStore.markSending('peer-concurrent');
  sentMsgStore.markSending('peer-concurrent');
  sentMsgStore.unmarkSending('peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('peer-concurrent'), true);
  sentMsgStore.unmarkSending('peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('peer-concurrent'), false);
});

test('sentMsgStore tracks in-flight User-bot sends until echo ID is marked', async () => {
  let resolveSend!: () => void;
  const sendDone = new Promise<void>(resolve => { resolveSend = resolve; });

  const tracked = sentMsgStore.trackUserBotSend(77701, async () => {
    await sendDone;
    sentMsgStore.markUserBotEcho(88801);
    return 88801;
  });

  // Simulate Bot API receiving the message before MTProto RPC resolves
  assert.equal(sentMsgStore.isUserBotEcho(88801), false);
  const waiter = sentMsgStore.waitForUserBotSends(77701, 88801, 2000);

  await new Promise(r => setTimeout(r, 20));
  resolveSend();

  await Promise.all([tracked, waiter]);
  assert.equal(sentMsgStore.isUserBotEcho(88801), true);
});

test('reactionEchoStore consumes exactly the number of marked echoes', () => {
  reactionEchoStore.mark('g', 'm', '/-heart');
  reactionEchoStore.mark('g', 'm', '/-heart');
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), true);
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), true);
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), false);
});

test('tgReactionEchoStore normalizes variation selectors and handles removal echoes', () => {
  tgReactionEchoStore.mark(-1001, 42, '❤');
  assert.equal(tgReactionEchoStore.consume(-1001, 42, '❤️'), true);
  assert.equal(tgReactionEchoStore.consume(-1001, 42, '❤'), false);

  tgReactionEchoStore.mark(-1001, 43, '');
  assert.equal(tgReactionEchoStore.consume(-1001, 43, ''), true);

  tgReactionEchoStore.mark(-1001, 44, '👍');
  tgReactionEchoStore.cancel(-1001, 44, '👍');
  assert.equal(tgReactionEchoStore.consume(-1001, 44, '👍'), false);
});

test('reactionEventDedupeStore normalizes target order and actor names', () => {
  const first = reactionEventDedupeStore.isDuplicateZaloInbound({
    zaloId: 'g-dedupe',
    targetMsgIds: ['b', 'a', 'a'],
    icon: '/-heart',
    actorName: '  Nguyễn   A ',
  });
  const second = reactionEventDedupeStore.isDuplicateZaloInbound({
    zaloId: 'g-dedupe',
    targetMsgIds: ['a', 'b'],
    icon: '/-heart',
    actorName: 'nguyễn a',
  });
  assert.equal(first, false);
  assert.equal(second, true);
});

test('reactionEventDedupeStore counts repeated actions by actionId and dedupes replays of the same action', () => {
  // Repeated identical tap → new actionId → NOT a duplicate
  assert.equal(
    reactionEventDedupeStore.isDuplicateZaloInbound({ zaloId: 'g', targetMsgIds: ['m'], icon: '/-heart', actionId: 'act-1' }),
    false,
  );
  assert.equal(
    reactionEventDedupeStore.isDuplicateZaloInbound({ zaloId: 'g', targetMsgIds: ['m'], icon: '/-heart', actionId: 'act-2' }),
    false,
  );
  // Same action re-emitted later (reconnect replay) → duplicate
  assert.equal(
    reactionEventDedupeStore.isDuplicateZaloInbound({ zaloId: 'g', targetMsgIds: ['m'], icon: '/-heart', actionId: 'act-1' }),
    true,
  );
});

test('reactionSummaryStore counts repeated same-emoji reactions per actor', () => {
  const entry = reactionSummaryStore.upsert(9402, '❤️', 'Alice');
  reactionSummaryStore.upsert(9402, '❤️', 'Alice');
  reactionSummaryStore.upsert(9402, '❤️', 'Alice');
  reactionSummaryStore.upsert(9402, '👍', 'Alice');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ ×3 <b>Alice</b>  👍 <b>Alice</b></i>');
});

test('recallNotifiedStore suppresses duplicate recall notifications and allows re-mark after unmark', () => {
  assert.equal(recallNotifiedStore.markIfFirst('recall-1'), true);
  assert.equal(recallNotifiedStore.markIfFirst('recall-1'), false);
  assert.equal(recallNotifiedStore.markIfFirst('recall-2'), true);
  recallNotifiedStore.unmark('recall-1');
  assert.equal(recallNotifiedStore.markIfFirst('recall-1'), true);
  assert.equal(recallNotifiedStore.markIfFirst('recall-1'), false);
});

test('reactionSummaryStore does not duplicate the same actor per emoji', () => {
  const entry = reactionSummaryStore.upsert(9401, '❤️', 'Alice');
  reactionSummaryStore.upsert(9401, '❤️', 'Alice');
  reactionSummaryStore.upsert(9401, '👍', 'Bob');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ ×2 <b>Alice</b>  👍 <b>Bob</b></i>');
});

test('reactionSummaryStore removes actor reactions cleanly by name or UID', () => {
  const entry = reactionSummaryStore.upsert(9403, '❤️', 'Xumi', 'u-xumi');
  reactionSummaryStore.upsert(9403, '❤️', 'Xumi', 'u-xumi');
  reactionSummaryStore.upsert(9403, '❤️', 'Ngọc Hiếu', 'u-hieu');
  reactionSummaryStore.upsert(9403, '❤️', 'Ngọc Hiếu', 'u-hieu');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ ×2 <b>Xumi</b>  ❤️ ×2 <b>Ngọc Hiếu</b></i>');

  // Remove Ngọc Hiếu even if display name resolved differently later, via actorUid
  reactionSummaryStore.removeActor(9403, 'Bạn', 'u-hieu');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ ×2 <b>Xumi</b></i>');

  // Re-adding starts from ×1 instead of stacking onto the removed count
  reactionSummaryStore.upsert(9403, '❤️', 'Ngọc Hiếu', 'u-hieu');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ ×2 <b>Xumi</b>  ❤️ <b>Ngọc Hiếu</b></i>');

  // Removing every actor yields empty summary text
  reactionSummaryStore.removeActor(9403, 'Xumi', 'u-xumi');
  reactionSummaryStore.removeActor(9403, 'Ngọc Hiếu', 'u-hieu');
  assert.equal(reactionSummaryStore.buildText(entry), '');
});

test('reactionSummaryStore escapes HTML special characters in actor names', () => {
  const entry = reactionSummaryStore.upsert(9404, '❤️', '<Alice & Bob>');
  assert.equal(reactionSummaryStore.buildText(entry), '<i>❤️ <b>&lt;Alice &amp; Bob&gt;</b></i>');
  reactionSummaryStore.clear(9404);
});

test('pollStore removes stale Telegram and UUID indexes when a poll is replaced', () => {
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9511,
    tgPollUUID: 'uuid-old',
    tgScoreMsgId: 9521,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9512,
    tgPollUUID: 'uuid-new',
    tgScoreMsgId: 9522,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  assert.equal(pollStore.getByTgMsgId(9511), undefined);
  assert.equal(pollStore.getByTgPollUUID('uuid-old'), undefined);
  assert.equal(pollStore.getByTgMsgId(9512)?.pollId, 9501);
  assert.equal(pollStore.getByTgPollUUID('uuid-new')?.pollId, 9501);
});

test('debounced msgStore persistence writes a gzip payload', async () => {
  msgStore.save(9601, ['persist-id'], quote('persist-id'));
  await new Promise(resolve => setTimeout(resolve, 1200));
  const data = await readFile(path.join(config.dataDir, 'msg-map.json'));
  assert.equal(data[0], 0x1f);
  assert.equal(data[1], 0x8b);
});

test('validateTopicsJson and store.restoreFromJson verify backup integrity and update memory without notify loop', async () => {
  assert.equal(validateTopicsJson('not-json'), null);
  assert.equal(validateTopicsJson(JSON.stringify({ topics: {}, zaloIndex: {} })), null);
  assert.equal(validateTopicsJson(JSON.stringify({ topics: { '10': { topicId: 10, zaloId: '', type: 0, name: 'x' } }, zaloIndex: {} })), null);

  let notifyCount = 0;
  setOnTopicsPersisted(() => { notifyCount++; });
  try {
    store.set({ topicId: 9701, zaloId: 'z-9701', type: 0, name: 'Before Restore' });
    assert.equal(notifyCount, 1);

    const backupPayload = JSON.stringify({
      tgGroupId: config.telegram.groupId,
      topics: {
        '9801': { topicId: 9801, zaloId: 'u-9801', type: 0, name: 'Alice' },
        '9802': { topicId: 9802, zaloId: 'g-9802', type: 1, name: 'Work Group', left: true },
      },
      zaloIndex: {
        '0:u-9801': 9801,
        '1:g-9802': 9802,
      },
    });

    const wrongGroupPayload = JSON.stringify({
      tgGroupId: -1009999999,
      topics: { '9803': { topicId: 9803, zaloId: 'u-9803', type: 0, name: 'Other' } },
      zaloIndex: { '0:u-9803': 9803 },
    });
    assert.equal(store.restoreFromJson(wrongGroupPayload), false);

    assert.equal(store.restoreFromJson(backupPayload), true);
    assert.equal(notifyCount, 1); // restoreFromJson must not trigger backup hook
    assert.equal(store.getTopicByZalo('u-9801', 0), 9801);
    assert.equal(store.getEntryByTopic(9802)?.name, 'Work Group');
    assert.equal(store.getEntryByTopic(9802)?.left, true);
    assert.equal(store.getTopicByZalo('z-9701', 0), undefined);

    assert.equal(store.setLeft(9802, false), true);
    assert.equal(store.getEntryByTopic(9802)?.left, undefined);
    assert.equal(store.setLeft(9801, true), false); // never sets left on DM topics

    const onDisk = JSON.parse(await readFile(path.join(config.dataDir, 'topics.json'), 'utf8')) as {
      tgGroupId?: number;
      topics: Record<string, unknown>;
    };
    assert.equal(onDisk.tgGroupId, config.telegram.groupId);
    assert.equal(Object.keys(onDisk.topics).length, 2);
  } finally {
    setOnTopicsPersisted(null);
  }
});

test('msgStore.getLastQuoteByZalo returns the newest quote with valid numeric msgId/cliMsgId for a thread', () => {
  msgStore.save(6101, ['8581000001'], {
    msgId: '8581000001',
    cliMsgId: '1796000001',
    uidFrom: '10001',
    ts: '100',
    msgType: 'webchat',
    content: 'first',
    ttl: 0,
    zaloId: 'u-peer-lq',
    threadType: 0,
  });
  msgStore.save(6102, ['8581000002'], {
    msgId: '8581000002',
    cliMsgId: '0',
    uidFrom: '10001',
    ts: '200',
    msgType: 'webchat',
    content: 'missing cli',
    ttl: 0,
    zaloId: 'u-peer-lq',
    threadType: 0,
  });
  msgStore.save(6103, ['8581000003'], {
    msgId: '8581000003',
    cliMsgId: '1796000003',
    uidFrom: '10001',
    ts: '300',
    msgType: 'webchat',
    content: 'latest',
    ttl: 0,
    zaloId: 'u-peer-lq',
    threadType: 0,
  });

  const latest = msgStore.getLastQuoteByZalo('u-peer-lq', 0);
  assert.equal(latest?.msgId, '8581000003');
  assert.equal(latest?.cliMsgId, '1796000003');
  assert.equal(msgStore.getRecentQuotesByZalo('u-peer-lq', 0, 5).length, 2);
  assert.equal(msgStore.getLastQuoteByZalo('u-peer-lq', 1), undefined);
  assert.equal(msgStore.getLastQuoteByZalo('u-nonexistent', 0), undefined);
});

test('friendsCache.remove and groupsCache.getAll maintain cache snapshots', async () => {
  friendsCache.set([
    { userId: 'fr-rm-1', displayName: 'One' },
    { userId: 'fr-rm-2', displayName: 'Two' },
  ]);
  friendsCache.upsert({ userId: 'fr-rm-3', displayName: 'Three', alias: 'Ba' });
  friendsCache.remove('fr-rm-1');
  assert.equal(friendsCache.get('fr-rm-1'), undefined);
  assert.equal(friendsCache.get('fr-rm-2')?.displayName, 'Two');
  assert.equal(friendsCache.get('fr-rm-3')?.alias, 'Ba');
  assert.equal(friendsCache.getAll().length, 2);

  groupsCache.set([{ groupId: 'gr-all-1', name: 'Nhóm Test', totalMember: 5, version: 'v1' }]);
  groupsCache.upsert({ groupId: 'gr-all-1', name: 'Nhóm Đổi Tên' });
  assert.equal(groupsCache.get('gr-all-1')?.version, 'v1');
  assert.equal(groupsCache.get('gr-all-1')?.totalMember, 5);
  assert.equal(groupsCache.get('gr-all-1')?.name, 'Nhóm Đổi Tên');

  groupsCache.upsert({ groupId: 'gr-all-2', name: 'Nhóm Hai', totalMember: 3, version: 'v2' });
  groupsCache.remove('gr-all-1');
  const all = groupsCache.getAll();
  assert.equal(all.length, 1);
  assert.equal(all[0]?.groupId, 'gr-all-2');
  all.pop();
  assert.equal(groupsCache.getAll().length, 1);

  // Wait for 800ms debounced persistence to write directory-cache.json.gz
  await new Promise(r => setTimeout(r, 950));
  const dirFile = path.join(config.dataDir, 'directory-cache.json.gz');
  const raw = await readFile(dirFile);
  assert.equal(raw[0], 0x1F);
  assert.equal(raw[1], 0x8B);
});
