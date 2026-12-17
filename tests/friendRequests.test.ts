import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-frq-test-${process.pid}-${Date.now()}`);

const { buildFriendRequestsView } = await import('../src/telegram/commands.js');

function getMarkupButtons(replyMarkup: unknown) {
  return (replyMarkup as {
    buttons: Array<Array<{ type: string; text: string; data?: Uint8Array | string }>>;
  }).buttons;
}

test('buildFriendRequestsView uses shared pagination format and hides nav on single page', () => {
  const received = Array.from({ length: 7 }, (_, i) => ({
    userId: `r${i + 1}`,
    displayName: `Người gửi ${i + 1}`,
  }));
  const sent = [{ userId: 's1', displayName: 'Người nhận 1' }];

  // Page 0 of 2: 5 received + 1 sent + Next (2/2) + Cancel
  const p0 = buildFriendRequestsView(received, sent, 0);
  const p0Rows = getMarkupButtons(p0.replyMarkup);
  assert.equal(p0Rows.length, 8);
  assert.deepEqual(p0Rows[6]?.map((b) => b.text), ['Tiếp theo (2/2) ➡️']);
  assert.deepEqual(p0Rows[7]?.map((b) => b.text), ['❌ Hủy']);
  assert.equal(Buffer.from(p0Rows[6]![0]!.data!).toString('utf8'), 'frq_pg:1');
  assert.equal(Buffer.from(p0Rows[7]![0]!.data!).toString('utf8'), 'frq_x');

  // Page 1 of 2: 2 received + Prev (1/2) + Cancel
  const p1 = buildFriendRequestsView(received, sent, 1);
  const p1Rows = getMarkupButtons(p1.replyMarkup);
  assert.equal(p1Rows.length, 4);
  assert.deepEqual(p1Rows[2]?.map((b) => b.text), ['⬅️ Trước (1/2)']);
  assert.deepEqual(p1Rows[3]?.map((b) => b.text), ['❌ Hủy']);

  // Single page (<= 5 items): no nav row, only item rows + Cancel
  const single = buildFriendRequestsView(received.slice(0, 2), [], 0);
  const singleRows = getMarkupButtons(single.replyMarkup);
  assert.equal(singleRows.length, 3);
  assert.deepEqual(singleRows[2]?.map((b) => b.text), ['❌ Hủy']);
});
