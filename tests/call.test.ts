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

test('parseZaloCallEvent parses missed voice/video calls with isCaller and isSelf fallback', () => {
  const incomingVoice = parseZaloCallEvent(
    'recommened.misscall',
    JSON.stringify({ duration: 0, isCaller: 0, calltype: 0 }),
    false,
  );
  assert.deepEqual(incomingVoice, {
    kind: 'missed',
    isOutgoing: false,
    isVideo: false,
    durationSec: 0,
  });
  assert.equal(formatZaloCallText(incomingVoice!), '📞 Cuộc gọi thoại nhỡ');

  // Outgoing missed call even if uidFrom was not "0" (relies on isCaller=1)
  const outgoingVideo = parseZaloCallEvent(
    'recommened.misscall',
    JSON.stringify({ duration: 0, isCaller: 1, calltype: 1 }),
    false,
  );
  assert.deepEqual(outgoingVideo, {
    kind: 'missed',
    isOutgoing: true,
    isVideo: true,
    durationSec: 0,
  });
  assert.equal(formatZaloCallText(outgoingVideo!), '📹 Cuộc gọi video đi (không trả lời)');

  // Fallback to msg.isSelf when isCaller is absent
  const fallbackOutgoing = parseZaloCallEvent('recommened.misscall', '{}', true);
  assert.equal(fallbackOutgoing?.isOutgoing, true);
  assert.equal(formatZaloCallText(fallbackOutgoing!), '📞 Cuộc gọi thoại đi (không trả lời)');
});

test('parseZaloCallEvent parses answered calls (calltime) with duration and direction', () => {
  const incomingAnswered = parseZaloCallEvent(
    'recommened.calltime',
    JSON.stringify({ duration: 15, isCaller: 0, calltype: 0 }),
    false,
  );
  assert.deepEqual(incomingAnswered, {
    kind: 'answered',
    isOutgoing: false,
    isVideo: false,
    durationSec: 15,
  });
  assert.equal(formatZaloCallText(incomingAnswered!), '📞 Cuộc gọi thoại đến (0 phút 15 giây)');

  const outgoingVideoAnswered = parseZaloCallEvent(
    'recommened.calltime',
    JSON.stringify({ duration: 125, isCaller: 1, calltype: 1 }),
    true,
  );
  assert.equal(formatZaloCallText(outgoingVideoAnswered!), '📹 Cuộc gọi video đi (2 phút 5 giây)');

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
  });
  assert.equal(formatZaloCallText(groupVideo!), '📹 Cuộc gọi video nhóm (1 phút 10 giây)');

  const groupZeroDuration = parseZaloCallEvent('recommended.groupcall', JSON.stringify({ duration: 0 }), true);
  assert.equal(formatZaloCallText(groupZeroDuration!), '📞 Cuộc gọi nhóm');
});

test('formatCallDuration handles seconds, minutes, hours, and empty strings', () => {
  assert.equal(formatCallDuration(0), '0 phút 0 giây');
  assert.equal(formatCallDuration(65), '1 phút 5 giây');
  assert.equal(formatCallDuration(3661), '1 giờ 1 phút 1 giây');
  assert.equal(parseZaloCallEvent('recommened.calltime', JSON.stringify({ duration: '' }), false)?.durationSec, undefined);
});
