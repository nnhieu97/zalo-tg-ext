import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { ThreadType } from 'zca-js';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-search-test-${process.pid}-${Date.now()}`);

const { friendsCache, groupsCache, store } = await import('../src/store.js');
const {
  SEARCH_PAGE_SIZE,
  clearSearchSessions,
  createSearchSession,
  deleteSearchSession,
  getSearchSession,
  renderSearchPage,
} = await import('../src/telegram/searchView.js');

function getMarkupButtons(replyMarkup: unknown) {
  return (replyMarkup as {
    buttons: Array<Array<{
      type: string;
      text: string;
      data?: Uint8Array | string;
      url?: string;
    }>>;
  }).buttons;
}

test('searchView paginates 5 items per page with 1 button per row, compact header, nav and cancel buttons', () => {
  clearSearchSessions();

  const friends = Array.from({ length: 8 }, (_, i) => ({
    userId: `u${i + 1}`,
    displayName: `Bạn ${String(i + 1).padStart(2, '0')}`,
  }));
  const groups = Array.from({ length: 4 }, (_, i) => ({
    groupId: `g${i + 1}`,
    name: `Nhóm ${String(i + 1).padStart(2, '0')}`,
    totalMember: 10,
  }));

  friendsCache.set(friends);
  groupsCache.set(groups);

  const matchedFriends = friendsCache.search('', Number.MAX_SAFE_INTEGER);
  const matchedGroups = groupsCache.search('', Number.MAX_SAFE_INTEGER);
  assert.equal(matchedFriends.length, 8);
  assert.equal(matchedGroups.length, 4);

  const query = 'Nguyễn Văn A rất dài để kiểm tra giới hạn 64 byte của callback_data Telegram';
  const session = createSearchSession({
    query,
    friends: matchedFriends,
    groups: matchedGroups,
  });

  assert.equal(SEARCH_PAGE_SIZE, 5);
  assert.ok(getSearchSession(session.id));

  // Page 0: 5 rows of 1 button + Next + Cancel
  const p0 = renderSearchPage(session, 0);
  assert.equal(p0.page, 0);
  assert.equal(p0.totalPages, 3);
  assert.equal(p0.html, `🔍 <b>Đã tìm thấy 12 kết quả cho</b> "<i>${query}</i>":`);

  const p0Rows = getMarkupButtons(p0.replyMarkup);
  // 5 result rows + 1 pagination row + 1 cancel row = 7 rows
  assert.equal(p0Rows.length, 7);
  for (let r = 0; r < 5; r++) {
    assert.equal(p0Rows[r]?.length, 1);
  }
  assert.equal(p0Rows[0]?.[0]?.text, '👤 Bạn 01');
  assert.equal(p0Rows[4]?.[0]?.text, '👤 Bạn 05');
  assert.deepEqual(p0Rows[5]?.map((b) => b.text), ['Tiếp theo (2/3) ➡️']);
  assert.deepEqual(p0Rows[6]?.map((b) => b.text), ['❌ Hủy']);

  // Verify every callback_data fits comfortably inside Telegram's 64-byte limit
  for (const row of p0Rows) {
    for (const btn of row) {
      if (btn.type === 'callback') {
        assert.ok(btn.data !== undefined);
        assert.ok(Buffer.from(btn.data).length <= 64);
      }
    }
  }

  // Page 1: items 6..10 (3 friends + 2 groups) -> 5 rows of 1 + Prev/Next + Cancel
  const p1 = renderSearchPage(session, 1);
  assert.equal(p1.page, 1);
  assert.equal(p1.html, `🔍 <b>Đã tìm thấy 12 kết quả cho</b> "<i>${query}</i>":`);
  const p1Rows = getMarkupButtons(p1.replyMarkup);
  assert.equal(p1Rows.length, 7);
  assert.equal(p1Rows[0]?.[0]?.text, '👤 Bạn 06');
  assert.equal(p1Rows[3]?.[0]?.text, '👥 Nhóm 01');
  assert.equal(p1Rows[4]?.[0]?.text, '👥 Nhóm 02');
  assert.deepEqual(p1Rows[5]?.map((b) => b.text), ['⬅️ Trước (1/3)', 'Tiếp theo (3/3) ➡️']);
  assert.deepEqual(p1Rows[6]?.map((b) => b.text), ['❌ Hủy']);

  // Page 2: remaining 2 items -> 2 rows of 1 + Prev + Cancel
  const p2 = renderSearchPage(session, 2);
  assert.equal(p2.page, 2);
  const p2Rows = getMarkupButtons(p2.replyMarkup);
  assert.equal(p2Rows.length, 4);
  assert.equal(p2Rows[0]?.length, 1);
  assert.equal(p2Rows[1]?.length, 1);
  assert.equal(p2Rows[0]?.[0]?.text, '👥 Nhóm 03');
  assert.equal(p2Rows[1]?.[0]?.text, '👥 Nhóm 04');
  assert.deepEqual(p2Rows[2]?.map((b) => b.text), ['⬅️ Trước (2/3)']);
  assert.deepEqual(p2Rows[3]?.map((b) => b.text), ['❌ Hủy']);

  deleteSearchSession(session.id);
  assert.equal(getSearchSession(session.id), null);
});

test('searchView renders phone/username matches identically to contact results without extra action buttons', () => {
  clearSearchSessions();
  store.set({ topicId: 777, zaloId: 'u1', type: ThreadType.User, name: 'An' });

  const session = createSearchSession({
    query: '0901234567',
    friends: [
      { userId: 'stranger1', displayName: 'Người Lạ' },
      { userId: 'u1', displayName: 'An' },
    ],
    groups: [],
  });

  const view = renderSearchPage(session, 0);
  assert.equal(view.totalPages, 1);
  assert.equal(view.html, '🔍 <b>Đã tìm thấy 2 kết quả cho</b> "<i>0901234567</i>":');

  const rows = getMarkupButtons(view.replyMarkup);
  // 2 uniform user rows + 1 cancel row (no pagination row, no Nhắn/Kết bạn row)
  assert.equal(rows.length, 3);
  assert.equal(rows[0]?.length, 1);
  assert.equal(rows[0]?.[0]?.text, '👤 Người Lạ');
  assert.equal(rows[0]?.[0]?.type, 'callback');
  assert.equal(Buffer.from(rows[0]![0]!.data!).toString('utf8'), 'sc:stranger1');
  assert.equal(rows[1]?.[0]?.text, '👤 An ✅');
  assert.equal(rows[1]?.[0]?.type, 'url');
  assert.ok(rows[1]?.[0]?.url?.endsWith('/777'));
  assert.deepEqual(rows[2]?.map((b) => b.text), ['❌ Hủy']);
});
