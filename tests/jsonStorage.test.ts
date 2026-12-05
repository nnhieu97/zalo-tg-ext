import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonTelegramStorage } from '../src/telegram/jsonStorage.js';

test('JsonTelegramStorage persists kv, authKeys, peers and refMessages across reloads', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-json-storage-'));
  const filePath = path.join(dir, 'bot-storage.json');

  try {
    const s1 = new JsonTelegramStorage(filePath);
    s1.driver.load();

    s1.kv.set('pts', new Uint8Array([1, 2, 3, 4]));
    s1.authKeys.set(2, new Uint8Array([10, 20, 30]));
    s1.authKeys.setTemp(2, 0, new Uint8Array([99]), Math.floor(Date.now() / 1000) + 300);

    s1.peers.store({
      id: -1001234567890,
      accessHash: '9876543210123456',
      isMin: false,
      usernames: ['MyTestGroup'],
      updated: 1700000000,
      complete: new Uint8Array([7, 8, 9]),
    });
    s1.peers.store({
      id: 42,
      accessHash: '111',
      isMin: true,
      usernames: ['MinUser'],
      updated: 1700000000,
      complete: new Uint8Array([1]),
    });

    s1.refMessages.store(42, -1001234567890, 555);
    s1.driver.save();
    s1.driver.destroy();

    const s2 = new JsonTelegramStorage(filePath);
    s2.driver.load();

    assert.deepEqual(Array.from(s2.kv.get('pts') ?? []), [1, 2, 3, 4]);
    assert.deepEqual(Array.from(s2.authKeys.get(2) ?? []), [10, 20, 30]);
    assert.deepEqual(
      Array.from(s2.authKeys.getTemp(2, 0, Math.floor(Date.now() / 1000)) ?? []),
      [99],
    );
    assert.equal(s2.authKeys.getTemp(2, 0, Math.floor(Date.now() / 1000) + 600), null);

    const group = s2.peers.getById(-1001234567890);
    assert.ok(group);
    assert.equal(group.accessHash, '9876543210123456');
    assert.equal(s2.peers.getByUsername('mytestgroup')?.id, -1001234567890);
    assert.equal(s2.peers.getByUsername('minuser'), null);
    assert.equal(s2.peers.getById(42)?.isMin, true);

    assert.deepEqual(s2.refMessages.getByPeer(42), [-1001234567890, 555]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
