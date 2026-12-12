import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-info-test-${process.pid}-${Date.now()}`);

const {
  buildGroupMainView,
  buildPaginationRow,
  buildUserMainView,
  fitCaptionHtml,
  getDefaultZaloAvatarBuffer,
} = await import('../src/telegram/infoPanel.js');

test('getDefaultZaloAvatarBuffer renders valid 512x512 PNGs for group and user and caches them', async () => {
  const groupPng = await getDefaultZaloAvatarBuffer('group');
  const userPng = await getDefaultZaloAvatarBuffer('user');

  assert.ok(Buffer.isBuffer(groupPng));
  assert.ok(Buffer.isBuffer(userPng));
  assert.deepEqual(groupPng.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.deepEqual(userPng.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(groupPng.readUInt32BE(16), 512);
  assert.equal(groupPng.readUInt32BE(20), 512);

  // Cached reference identity
  assert.equal(await getDefaultZaloAvatarBuffer('group'), groupPng);
  assert.equal(await getDefaultZaloAvatarBuffer('user'), userPng);
});

test('buildPaginationRow renders exact first/middle/last page labels', () => {
  assert.deepEqual(buildPaginationRow(0, 1, (p) => `i:ag:1:${p}`), []);

  const first = buildPaginationRow(0, 6, (p) => `i:ag:1:${p}`);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.text, 'Tiếp theo (2/6) ➡️');

  const middle = buildPaginationRow(1, 6, (p) => `i:ag:1:${p}`);
  assert.equal(middle.length, 2);
  assert.equal(middle[0]?.text, '⬅️ Trước (1/6)');
  assert.equal(middle[1]?.text, 'Tiếp theo (3/6) ➡️');

  const last = buildPaginationRow(5, 6, (p) => `i:ag:1:${p}`);
  assert.equal(last.length, 1);
  assert.equal(last[0]?.text, '⬅️ Trước (5/6)');
});

test('fitCaptionHtml keeps captions within Telegram 1024-char limit', () => {
  const short = '<b>Nhóm A</b>\n• ID: <code>123</code>';
  assert.equal(fitCaptionHtml(short), short);

  const longLines = Array.from({ length: 40 }, (_, i) => `• Dòng thông tin số ${i}: ${'x'.repeat(30)}`);
  const fitted = fitCaptionHtml(longLines.join('\n'), 1020);
  const plain = fitted.replace(/<[^>]+>/g, '');
  assert.ok(plain.length <= 1020);
  assert.ok(fitted.endsWith('…'));
});

test('buildGroupMainView hides admin/link controls for regular members and shows them for admins', () => {
  const baseGroup = {
    groupId: '12345',
    name: 'Nhóm Demo',
    avatarUrl: '',
    memberIds: ['1', '2'],
    totalMember: 2,
    maxMember: 1000,
    creatorId: '1',
    adminIds: new Set<string>(),
    ownUid: '2',
    isAdminOrCreator: false,
    desc: '',
    typeLabel: 'Nhóm',
    createdDate: null,
    settingTags: [],
    linkEnabled: true,
    inviteLink: 'https://zalo.me/g/abc',
    pendingCount: 3,
  };

  const memberView = buildGroupMainView(99, baseGroup);
  const memberButtons = (memberView.replyMarkup as { buttons: Array<Array<{ text: string }>> }).buttons
    .flat()
    .map((b) => b.text);
  assert.ok(!memberButtons.some((t) => t.includes('link mời')));
  assert.ok(!memberButtons.some((t) => t.includes('Chờ duyệt')));
  assert.ok(!memberButtons.some((t) => t.includes('DS chặn')));
  assert.ok(memberButtons.some((t) => t.includes('Đổi ảnh đại diện')));

  const adminView = buildGroupMainView(99, { ...baseGroup, ownUid: '1', isAdminOrCreator: true });
  const adminButtons = (adminView.replyMarkup as { buttons: Array<Array<{ text: string }>> }).buttons
    .flat()
    .map((b) => b.text);
  assert.ok(adminButtons.some((t) => t.includes('Tắt link mời')));
  assert.ok(adminButtons.some((t) => t.includes('Chờ duyệt (3)')));
  assert.ok(adminButtons.some((t) => t.includes('DS chặn')));
});

test('buildUserMainView reflects friend status in both caption and inline button', () => {
  const baseUser = {
    uid: '999',
    zaloName: 'Bạn A',
    contactName: 'Bạn A',
    phoneNumber: '',
    avatarUrl: '',
    isFriend: true,
    isBlocked: false,
    genderLabel: null,
    birthday: null,
    bio: null,
    lastOnlineLabel: null,
  };

  const friendView = buildUserMainView(10, baseUser);
  assert.ok(friendView.caption.includes('Bạn bè'));
  const friendButtons = (friendView.replyMarkup as { buttons: Array<Array<{ text: string }>> }).buttons
    .flat()
    .map((b) => b.text);
  assert.ok(friendButtons.includes('❌ Xóa bạn'));

  const strangerView = buildUserMainView(10, { ...baseUser, isFriend: false });
  assert.ok(strangerView.caption.includes('Người lạ'));
  const strangerButtons = (strangerView.replyMarkup as { buttons: Array<Array<{ text: string }>> }).buttons
    .flat()
    .map((b) => b.text);
  assert.ok(strangerButtons.includes('➕ Kết bạn'));
  assert.ok(!strangerButtons.includes('❌ Xóa bạn'));
  assert.ok(!strangerButtons.includes('❌ Hủy kết bạn'));

  const sentRequestView = buildUserMainView(10, {
    ...baseUser,
    isFriend: false,
    hasSentFriendRequest: true,
  });
  assert.ok(sentRequestView.caption.includes('Đã gửi lời mời kết bạn'));
  assert.ok(!sentRequestView.caption.includes('Người lạ'));
  const sentRequestButtons = (sentRequestView.replyMarkup as { buttons: Array<Array<{ text: string; data?: unknown }>> }).buttons
    .flat();
  assert.ok(sentRequestButtons.some((b) => b.text === '❌ Hủy kết bạn'));
  assert.ok(!sentRequestButtons.some((b) => b.text === '➕ Kết bạn'));

  const receivedRequestView = buildUserMainView(10, {
    ...baseUser,
    isFriend: false,
    hasReceivedFriendRequest: true,
  });
  assert.ok(receivedRequestView.caption.includes('Đang chờ được đồng ý kết bạn'));
  assert.ok(!receivedRequestView.caption.includes('Người lạ'));
  const receivedRequestButtons = (receivedRequestView.replyMarkup as { buttons: Array<Array<{ text: string }>> }).buttons
    .flat()
    .map((b) => b.text);
  assert.ok(receivedRequestButtons.includes('✅ Đồng ý kết bạn'));
  assert.ok(receivedRequestButtons.includes('❌ Từ chối kết bạn'));
  assert.ok(!receivedRequestButtons.includes('➕ Kết bạn'));
  assert.ok(!receivedRequestButtons.includes('❌ Hủy kết bạn'));
});
