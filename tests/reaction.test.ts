import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractReactionTargetMsgIds,
  resolveNativeTelegramReactionPlan,
} from '../src/zalo/reaction.js';

test('uses cMsgID when Zalo mobile emits gMsgID=0', () => {
  assert.deepEqual(extractReactionTargetMsgIds({
    msgId: 'reaction-event-id',
    cliMsgId: 'reaction-client-id',
    content: { rMsg: [{ gMsgID: 0, cMsgID: 1782286269667 }] },
  }), ['1782286269667']);
});

test('prefers target IDs over outer reaction event IDs', () => {
  assert.deepEqual(extractReactionTargetMsgIds({
    msgId: 'event-global',
    cliMsgId: 'event-client',
    content: { rMsg: [{ gMsgID: 'target-global', cMsgID: 'target-client' }] },
  }), ['target-global', 'target-client']);
});

test('collects every target in a catch-up reaction payload', () => {
  assert.deepEqual(extractReactionTargetMsgIds({
    content: { rMsg: [
      { gMsgID: 'g1', cMsgID: 'c1' },
      { gMsgID: 'g2', cMsgID: 'c2' },
    ] },
  }), ['g1', 'c1', 'g2', 'c2']);
});

test('deduplicates IDs while preserving first-seen order', () => {
  assert.deepEqual(extractReactionTargetMsgIds({
    content: { rMsg: [
      { gMsgID: 'same', cMsgID: 'same' },
      { gMsgID: 'same', cMsgID: 'other' },
    ] },
  }), ['same', 'other']);
});

test('filters zero, blank, null-like and whitespace-only IDs', () => {
  assert.deepEqual(extractReactionTargetMsgIds({
    content: { rMsg: [
      { gMsgID: ' 0 ', cMsgID: '  ' },
      { gMsgID: 0, cMsgID: undefined },
    ] },
  }), []);
});

test('falls back to outer IDs for legacy payloads without rMsg targets', () => {
  assert.deepEqual(extractReactionTargetMsgIds({ msgId: ' m1 ', cliMsgId: 'c1' }), ['m1', 'c1']);
});

test('handles missing payload safely', () => {
  assert.deepEqual(extractReactionTargetMsgIds(undefined), []);
  assert.deepEqual(extractReactionTargetMsgIds(null), []);
});

test('resolveNativeTelegramReactionPlan uses User-bot only in DMs and routes all group reactions to summary', () => {
  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: true,
    rIcon: '/-heart',
    tgReaction: '❤',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'send', actor: 'user', emoji: '❤' });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 1,
    isSelfReaction: true,
    rIcon: '/-heart',
    tgReaction: '❤',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'summary', isRemove: false });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 1,
    isSelfReaction: true,
    rIcon: '',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'summary', isRemove: true });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: true,
    rIcon: '',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'send', actor: 'user', emoji: null });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: true,
    rIcon: '/-heart',
    tgReaction: '❤',
    dmNativeReaction: true,
    userClientReady: false,
  }), { action: 'summary', isRemove: false });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: true,
    rIcon: '',
    dmNativeReaction: true,
    userClientReady: false,
  }), { action: 'summary', isRemove: true });
});

test('resolveNativeTelegramReactionPlan routes DM peer add/remove via Bot and group peer add/remove to summary', () => {
  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: false,
    rIcon: '/-strong',
    tgReaction: '👍',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'send', actor: 'bot', emoji: '👍' });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: false,
    rIcon: '',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'send', actor: 'bot', emoji: null });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 1,
    isSelfReaction: false,
    rIcon: '/-strong',
    tgReaction: '👍',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'summary', isRemove: false });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 1,
    isSelfReaction: false,
    rIcon: '',
    dmNativeReaction: true,
    userClientReady: true,
  }), { action: 'summary', isRemove: true });

  assert.deepEqual(resolveNativeTelegramReactionPlan({
    threadType: 0,
    isSelfReaction: false,
    rIcon: '',
    dmNativeReaction: false,
    userClientReady: true,
  }), { action: 'summary', isRemove: true });
});
