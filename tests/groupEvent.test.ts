import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGroupMembershipEvent,
  isGroupDispersedOnZalo,
} from '../src/zalo/groupEvent.js';

test('classifyGroupMembershipEvent handles group dispersal for both creator and member', () => {
  const creatorPlan = classifyGroupMembershipEvent({
    type: 'leave',
    members: [{ id: 'creator-1', dName: 'Trưởng Nhóm' }],
    ownUid: 'creator-1',
    isDispersed: true,
    wasAlreadyLeft: false,
  });
  assert.deepEqual(creatorPlan, {
    groupsCacheAction: 'remove',
    storeAction: 'remove',
    notifHtml: '<i>⚠️ Trưởng nhóm đã giải tán nhóm.</i>',
  });

  const memberPlan = classifyGroupMembershipEvent({
    type: 'leave',
    members: [{ id: 'member-2', dName: 'Thành Viên' }],
    ownUid: 'member-2',
    isDispersed: true,
    wasAlreadyLeft: false,
  });
  assert.deepEqual(memberPlan, {
    groupsCacheAction: 'remove',
    storeAction: 'remove',
    notifHtml: '<i>⚠️ Trưởng nhóm đã giải tán nhóm.</i>',
  });
});

test('classifyGroupMembershipEvent distinguishes own leave, member leave, remove, block, and rejoin', () => {
  const ownLeave = classifyGroupMembershipEvent({
    type: 'leave',
    members: [{ id: 'me', dName: 'Tôi' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: false,
  });
  assert.equal(ownLeave.groupsCacheAction, 'remove');
  assert.equal(ownLeave.storeAction, 'setLeft');
  assert.equal(ownLeave.notifHtml, '<i>🚪 Bạn đã rời nhóm.</i>');

  const echoLeave = classifyGroupMembershipEvent({
    type: 'leave',
    members: [{ id: 'me', dName: 'Tôi' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: true,
  });
  assert.equal(echoLeave.notifHtml, null);

  const otherLeave = classifyGroupMembershipEvent({
    type: 'leave',
    members: [{ id: 'other', dName: 'Bạn A' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: false,
  });
  assert.equal(otherLeave.groupsCacheAction, 'decrement');
  assert.equal(otherLeave.storeAction, 'none');
  assert.equal(otherLeave.notifHtml, '<i>➖ <b>Bạn A</b> đã rời nhóm.</i>');

  const ownRemoved = classifyGroupMembershipEvent({
    type: 'remove_member',
    members: [{ id: 'me', dName: 'Tôi' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: false,
  });
  assert.equal(ownRemoved.storeAction, 'setLeft');
  assert.equal(ownRemoved.notifHtml, '<i>🚫 Bạn đã bị xóa khỏi nhóm.</i>');

  const ownBlocked = classifyGroupMembershipEvent({
    type: 'block_member',
    members: [{ id: 'me', dName: 'Tôi' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: false,
  });
  assert.equal(ownBlocked.storeAction, 'setLeft');
  assert.equal(ownBlocked.notifHtml, '<i>🔒 Bạn đã bị chặn khỏi nhóm.</i>');

  const ownRejoined = classifyGroupMembershipEvent({
    type: 'join',
    members: [{ id: 'me', dName: 'Tôi' }],
    ownUid: 'me',
    isDispersed: false,
    wasAlreadyLeft: true,
  });
  assert.equal(ownRejoined.groupsCacheAction, 'upsertFromInfo');
  assert.equal(ownRejoined.storeAction, 'clearLeft');
  assert.equal(ownRejoined.notifHtml, '<i>➕ Bạn đã được thêm lại vào nhóm.</i>');
});

test('isGroupDispersedOnZalo ignores transient network failures and detects missing groups', async () => {
  assert.equal(
    await isGroupDispersedOnZalo({ getGroupInfo: async () => ({ gridInfoMap: {} }) }, 'g1'),
    true,
  );
  assert.equal(
    await isGroupDispersedOnZalo({ getGroupInfo: async () => ({ removedsGroup: ['g1'], gridInfoMap: {} }) }, 'g1'),
    true,
  );
  assert.equal(
    await isGroupDispersedOnZalo({ getGroupInfo: async () => ({ gridInfoMap: { g1: { name: 'Ok' } } }) }, 'g1'),
    false,
  );
  assert.equal(
    await isGroupDispersedOnZalo(
      { getGroupInfo: async () => { throw Object.assign(new Error('Nhóm không tồn tại'), { code: 114 }); } },
      'g1',
    ),
    true,
  );
  assert.equal(
    await isGroupDispersedOnZalo(
      { getGroupInfo: async () => { throw Object.assign(new Error('fetch failed'), { code: 'ETIMEDOUT' }); } },
      'g1',
    ),
    false,
  );
});
