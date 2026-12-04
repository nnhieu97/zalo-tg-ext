import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCallDuration,
  formatZaloCallText,
  parseZaloCallEvent,
} from '../src/zalo/call.js';

test('parseZaloCallEvent ignores non-call chat.recommended actions', () => {
  assert.equal(parseZaloCallEvent('recommened.link', '{}', false), null);
  assert.equal(parseZaloCallEvent(undefined, '{}', false), null);
});

test('parseZaloCallEvent distinguishes all outgoing 1-1 misscall reasons and video variant', () => {
  const cases: Array<{ params: Record<string, unknown>; expected: string }> = [
    { params: { duration: 0, reason: 4, isCaller: 1, calltype: 0 }, expected: '📞 Bạn đã hủy cuộc gọi thoại' },
    { params: { duration: 0, reason: 3, isCaller: 1, calltype: 0 }, expected: '📞 Người nhận từ chối cuộc gọi thoại' },
    { params: { duration: 0, reason: 1, isCaller: 1, calltype: 0 }, expected: '📞 Cuộc gọi thoại Người nhận bận' },
    { params: { duration: 0, reason: 2, isCaller: 1, calltype: 0 }, expected: '📞 Cuộc gọi thoại đi (0 giây)' },
    { params: { duration: 0, reason: 0, isCaller: 1, calltype: 0 }, expected: '📞 Người nhận không liên lạc được' },
    { params: { duration: 0, reason: 0, isCaller: 1, calltype: 1 }, expected: '📹 Người nhận không liên lạc được' },
    { params: { duration: 0, reason: 4, isCaller: 1, calltype: 1 }, expected: '📹 Bạn đã hủy cuộc gọi video' },
  ];

  for (const { params, expected } of cases) {
    const parsed = parseZaloCallEvent('recommened.misscall', JSON.stringify(params), true);
    assert.ok(parsed);
    assert.equal(parsed.isOutgoing, true);
    assert.equal(formatZaloCallText(parsed), expected);
  }

  // Fallback to msg.isSelf when isCaller is absent
  const fallbackOutgoing = parseZaloCallEvent('recommened.misscall', '{}', true);
  assert.equal(fallbackOutgoing?.isOutgoing, true);
  assert.equal(formatZaloCallText(fallbackOutgoing!), '📞 Cuộc gọi thoại đi (0 giây)');
});

test('parseZaloCallEvent distinguishes all incoming 1-1 misscall reasons', () => {
  const cases: Array<{ params: Record<string, unknown>; expected: string }> = [
    { params: { duration: 0, reason: 0, isCaller: 0, calltype: 0 }, expected: '📞 Bạn bị nhỡ cuộc gọi thoại' },
    { params: { duration: 0, reason: 1, isCaller: 0, calltype: 0 }, expected: '📞 Bạn bị nhỡ cuộc gọi thoại' },
    { params: { duration: 0, reason: 3, isCaller: 0, calltype: 0 }, expected: '📞 Bạn đã từ chối cuộc gọi thoại' },
    { params: { duration: 0, reason: 0, isCaller: 0, calltype: 1 }, expected: '📹 Bạn bị nhỡ cuộc gọi video' },
    { params: { duration: 0, reason: 3, isCaller: 0, calltype: 1 }, expected: '📹 Bạn đã từ chối cuộc gọi video' },
  ];

  for (const { params, expected } of cases) {
    const parsed = parseZaloCallEvent('recommened.misscall', JSON.stringify(params), false);
    assert.ok(parsed);
    assert.equal(parsed.isOutgoing, false);
    assert.equal(formatZaloCallText(parsed), expected);
  }
});

test('parseZaloCallEvent parses answered calls (calltime) with concise duration and direction', () => {
  const incomingVoice = parseZaloCallEvent(
    'recommened.calltime',
    JSON.stringify({ duration: 2, isCaller: 0, calltype: 0 }),
    false,
  );
  assert.deepEqual(incomingVoice, {
    kind: 'answered',
    isOutgoing: false,
    isVideo: false,
    durationSec: 2,
    reason: undefined,
  });
  assert.equal(formatZaloCallText(incomingVoice!), '📞 Cuộc gọi thoại đến (2 giây)');

  const outgoingVoice = parseZaloCallEvent(
    'recommened.calltime',
    JSON.stringify({ duration: 35, isCaller: 1, calltype: 0 }),
    true,
  );
  assert.equal(formatZaloCallText(outgoingVoice!), '📞 Cuộc gọi thoại đi (35 giây)');

  const outgoingVideoMinutes = parseZaloCallEvent(
    'recommened.calltime',
    JSON.stringify({ duration: 125, isCaller: 1, calltype: 1 }),
    true,
  );
  assert.equal(formatZaloCallText(outgoingVideoMinutes!), '📹 Cuộc gọi video đi (2 phút 5 giây)');

  const noDurationAnswered = parseZaloCallEvent('recommened.calltime', 'bad-json', false);
  assert.equal(formatZaloCallText(noDurationAnswered!), '📞 Cuộc gọi thoại đến');
});

test('parseZaloCallEvent handles group calls and spelled-variant actions', () => {
  const groupVideo = parseZaloCallEvent(
    'recommened.groupcall',
    { duration: '70', callType: 'video' },
    false,
  );
  assert.deepEqual(groupVideo, {
    kind: 'group',
    isOutgoing: false,
    isVideo: true,
    durationSec: 70,
    reason: undefined,
  });
  assert.equal(formatZaloCallText(groupVideo!), '📹 Cuộc gọi video nhóm (1 phút 10 giây)');

  const groupZeroDuration = parseZaloCallEvent('recommended.groupcall', JSON.stringify({ duration: 0 }), true);
  assert.equal(formatZaloCallText(groupZeroDuration!), '📞 Cuộc gọi nhóm');
});

test('formatCallDuration omits zero hours and zero minutes under 1 minute / 1 hour', () => {
  assert.equal(formatCallDuration(0), '0 giây');
  assert.equal(formatCallDuration(4), '4 giây');
  assert.equal(formatCallDuration(59), '59 giây');
  assert.equal(formatCallDuration(65), '1 phút 5 giây');
  assert.equal(formatCallDuration(3661), '1 giờ 1 phút 1 giây');
  assert.equal(parseZaloCallEvent('recommened.calltime', JSON.stringify({ duration: '' }), false)?.durationSec, undefined);
});
