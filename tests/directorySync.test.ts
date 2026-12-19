import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-dirsync-test-${process.pid}-${Date.now()}`);

const { groupsCache, store } = await import('../src/store.js');
const {
  computeGroupSyncPlan,
  refreshGroupsIncremental,
} = await import('../src/zalo/directorySync.js');

test('computeGroupSyncPlan keeps unchanged versions and selects new/changed groups', () => {
  const cached = [
    { groupId: 'g1', name: 'Group 1', totalMember: 10, version: '100' },
    { groupId: 'g2', name: 'Group 2', totalMember: 20, version: '200' },
    { groupId: 'g3', name: 'Removed', totalMember: 5, version: '300' },
  ];
  const gridVerMap = {
    g1: '100',
    g2: '201',
    g4: '400',
  };

  const incremental = computeGroupSyncPlan(gridVerMap, cached, false);
  assert.deepEqual(incremental.kept.map((g) => g.groupId), ['g1']);
  assert.deepEqual(incremental.toFetch.sort(), ['g2', 'g4']);
  assert.equal(incremental.removedCount, 1);

  const forced = computeGroupSyncPlan(gridVerMap, cached, true);
  assert.equal(forced.kept.length, 0);
  assert.deepEqual(forced.toFetch.sort(), ['g1', 'g2', 'g4']);
});

test('refreshGroupsIncremental skips getGroupInfo for unchanged groups and syncs left state', async () => {
  groupsCache.set([
    { groupId: 'g-keep', name: 'Nhóm Giữ Nguyên', totalMember: 12, version: 'v1' },
    { groupId: 'g-old', name: 'Nhóm Đã Rời', totalMember: 4, version: 'v0' },
  ]);
  store.set({ topicId: 8801, zaloId: 'g-keep', type: 1, name: 'Nhóm Giữ Nguyên' });
  store.set({ topicId: 8802, zaloId: 'g-old', type: 1, name: 'Nhóm Đã Rời' });
  store.set({ topicId: 8803, zaloId: 'g-rejoin', type: 1, name: 'Nhóm Quay Lại', left: true });

  const fetchedBatches: string[][] = [];
  const fakeApi = {
    getAllGroups: async () => ({
      version: '999',
      gridVerMap: {
        'g-keep': 'v1',
        'g-new': 'v2',
        'g-rejoin': 'v3',
      },
    }),
    getGroupInfo: async (batch: string[]) => {
      fetchedBatches.push(batch);
      return {
        gridInfoMap: {
          'g-new': { name: 'Nhóm Mới', totalMember: 7 },
          'g-rejoin': { name: 'Nhóm Quay Lại', totalMember: 9 },
        },
      };
    },
  } as never;

  const res = await refreshGroupsIncremental(fakeApi, {
    forceFull: false,
    pruneTopics: true,
    batchDelayMs: 0,
  });

  assert.deepEqual(fetchedBatches, [['g-new', 'g-rejoin']]);
  assert.equal(res.fetched, 2);
  assert.equal(res.total, 3);
  assert.equal(res.prunedTopics, 1);
  assert.equal(groupsCache.get('g-keep')?.name, 'Nhóm Giữ Nguyên');
  assert.equal(groupsCache.get('g-new')?.name, 'Nhóm Mới');
  assert.equal(groupsCache.get('g-new')?.version, 'v2');
  assert.equal(groupsCache.get('g-old'), undefined);
  assert.equal(store.getEntryByTopic(8802)?.left, true);
  assert.equal(store.getEntryByTopic(8803)?.left, undefined);
  assert.equal(store.getEntryByTopic(8801)?.name, 'Nhóm Giữ Nguyên');
});
