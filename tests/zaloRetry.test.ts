import test from 'node:test';
import assert from 'node:assert/strict';
import { withZaloRetry, zaloApiWithRetry } from '../src/utils/zaloRetry.js';

test('withZaloRetry executes thunk and returns result', async () => {
  const res = await withZaloRetry(async () => ({ message: { msgId: 123 } }), 'sendMessage');
  assert.deepEqual(res, { message: { msgId: 123 } });
});

test('zaloApiWithRetry wraps API methods and rejects thunk arguments', async () => {
  const api = zaloApiWithRetry({
    async sendMessage(text: string) {
      return { message: { msgId: text.length } };
    },
  });
  const res = await api.sendMessage('hello');
  assert.deepEqual(res, { message: { msgId: 5 } });

  assert.throws(
    () => zaloApiWithRetry((() => Promise.resolve()) as unknown as object),
    TypeError,
  );
});
