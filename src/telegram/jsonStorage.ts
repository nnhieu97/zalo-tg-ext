import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  IAuthKeysRepository,
  IKeyValueRepository,
  IPeersRepository,
  IReferenceMessagesRepository,
  IStorageDriver,
  ITelegramStorageProvider,
} from '@mtcute/core';

interface SerializedPeer {
  id: number;
  accessHash: string;
  isMin: boolean;
  usernames: string[];
  updated: number;
  phone?: string;
  completeB64: string;
}

interface SerializedStorage {
  version: 1;
  kv: Record<string, string>;
  authKeys: Record<string, string>;
  authKeysTemp: Record<string, { keyB64: string; expires: number }>;
  peers: SerializedPeer[];
  refMessages: Record<string, string[]>;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function atomicWritePrivateJson(filePath: string, payload: SerializedStorage): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Windows / unsupported FS
  }
  renameSync(tmpPath, filePath);
}

class JsonStorageDriver implements IStorageDriver {
  readonly filePath: string;
  private loaded = false;
  private dirty = false;

  readonly kvMap = new Map<string, Uint8Array>();
  readonly authKeysMap = new Map<number, Uint8Array>();
  readonly authKeysTempMap = new Map<string, { key: Uint8Array; expires: number }>();
  readonly peersMap = new Map<number, IPeersRepository.PeerInfo>();
  readonly usernameIndex = new Map<string, number>();
  readonly phoneIndex = new Map<string, number>();
  readonly refsMap = new Map<number, Set<string>>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  markDirty(): void {
    this.dirty = true;
  }

  load(): void {
    if (this.loaded) return;
    this.loaded = true;

    if (!existsSync(this.filePath)) return;
    let raw: SerializedStorage;
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as SerializedStorage;
    } catch (err) {
      console.warn(`[JsonTelegramStorage] Failed to parse ${this.filePath}, starting fresh:`, err);
      return;
    }

    if (raw.kv) {
      for (const [k, v] of Object.entries(raw.kv)) {
        this.kvMap.set(k, fromBase64(v));
      }
    }
    if (raw.authKeys) {
      for (const [dcStr, kB64] of Object.entries(raw.authKeys)) {
        const dc = Number(dcStr);
        if (Number.isInteger(dc)) this.authKeysMap.set(dc, fromBase64(kB64));
      }
    }
    if (raw.authKeysTemp) {
      for (const [k, entry] of Object.entries(raw.authKeysTemp)) {
        this.authKeysTempMap.set(k, { key: fromBase64(entry.keyB64), expires: entry.expires });
      }
    }
    if (Array.isArray(raw.peers)) {
      for (const p of raw.peers) {
        const info: IPeersRepository.PeerInfo = {
          id: p.id,
          accessHash: p.accessHash,
          isMin: p.isMin,
          usernames: p.usernames ?? [],
          updated: p.updated,
          ...(p.phone ? { phone: p.phone } : {}),
          complete: fromBase64(p.completeB64),
        };
        this.peersMap.set(info.id, info);
        for (const u of info.usernames) {
          this.usernameIndex.set(u.toLowerCase(), info.id);
        }
        if (info.phone) this.phoneIndex.set(info.phone, info.id);
      }
    }
    if (raw.refMessages) {
      for (const [peerIdStr, refs] of Object.entries(raw.refMessages)) {
        const peerId = Number(peerIdStr);
        if (Number.isInteger(peerId) && Array.isArray(refs)) {
          this.refsMap.set(peerId, new Set(refs));
        }
      }
    }
  }

  saveNow(): void {
    const kv: Record<string, string> = {};
    for (const [k, v] of this.kvMap) kv[k] = toBase64(v);

    const authKeys: Record<string, string> = {};
    for (const [dc, k] of this.authKeysMap) authKeys[String(dc)] = toBase64(k);

    const authKeysTemp: Record<string, { keyB64: string; expires: number }> = {};
    for (const [k, entry] of this.authKeysTempMap) {
      authKeysTemp[k] = { keyB64: toBase64(entry.key), expires: entry.expires };
    }

    const peers: SerializedPeer[] = [];
    for (const p of this.peersMap.values()) {
      peers.push({
        id: p.id,
        accessHash: p.accessHash,
        isMin: p.isMin,
        usernames: p.usernames,
        updated: p.updated,
        ...(p.phone ? { phone: p.phone } : {}),
        completeB64: toBase64(p.complete),
      });
    }

    const refMessages: Record<string, string[]> = {};
    for (const [peerId, refs] of this.refsMap) {
      if (refs.size > 0) refMessages[String(peerId)] = Array.from(refs);
    }

    atomicWritePrivateJson(this.filePath, {
      version: 1,
      kv,
      authKeys,
      authKeysTemp,
      peers,
      refMessages,
    });
    this.dirty = false;
  }

  save(): void {
    if (!this.dirty) return;
    this.saveNow();
  }

  destroy(): void {
    if (this.dirty) {
      try {
        this.saveNow();
      } catch (err) {
        console.warn('[JsonTelegramStorage] Failed to flush on destroy:', err);
      }
    }
  }
}

/**
 * Pure-JS JSON-backed implementation of mtcute's {@link ITelegramStorageProvider}.
 * Persists auth keys, peer access hashes, ref messages, and update state (pts/qts)
 * with owner-only file permissions (0o600) and atomic rename, avoiding native C++
 * bindings (better-sqlite3).
 */
export class JsonTelegramStorage implements ITelegramStorageProvider {
  readonly driver: JsonStorageDriver;
  readonly kv: IKeyValueRepository;
  readonly authKeys: IAuthKeysRepository;
  readonly peers: IPeersRepository;
  readonly refMessages: IReferenceMessagesRepository;

  constructor(filePath: string) {
    const driver = new JsonStorageDriver(filePath);
    this.driver = driver;

    this.kv = {
      set: (key, value) => {
        driver.kvMap.set(key, new Uint8Array(value));
        driver.markDirty();
      },
      get: (key) => driver.kvMap.get(key) ?? null,
      delete: (key) => {
        if (driver.kvMap.delete(key)) driver.markDirty();
      },
      deleteAll: () => {
        if (driver.kvMap.size > 0) {
          driver.kvMap.clear();
          driver.markDirty();
        }
      },
    };

    this.authKeys = {
      set: (dc, key) => {
        if (key) driver.authKeysMap.set(dc, new Uint8Array(key));
        else driver.authKeysMap.delete(dc);
        driver.saveNow();
      },
      get: (dc) => driver.authKeysMap.get(dc) ?? null,
      setTemp: (dc, idx, key, expires) => {
        const k = `${dc}:${idx}`;
        if (key) driver.authKeysTempMap.set(k, { key: new Uint8Array(key), expires });
        else driver.authKeysTempMap.delete(k);
        driver.saveNow();
      },
      getTemp: (dc, idx, now) => {
        const entry = driver.authKeysTempMap.get(`${dc}:${idx}`);
        if (!entry || now > entry.expires) return null;
        return entry.key;
      },
      deleteByDc: (dc) => {
        driver.authKeysMap.delete(dc);
        for (const k of driver.authKeysTempMap.keys()) {
          if (k.startsWith(`${dc}:`)) driver.authKeysTempMap.delete(k);
        }
        driver.saveNow();
      },
      deleteAll: () => {
        driver.authKeysMap.clear();
        driver.authKeysTempMap.clear();
        driver.saveNow();
      },
    };

    this.peers = {
      store: (peer) => {
        const old = driver.peersMap.get(peer.id);
        if (old) {
          for (const u of old.usernames) {
            driver.usernameIndex.delete(u.toLowerCase());
          }
          if (old.phone) driver.phoneIndex.delete(old.phone);
        }
        for (const u of peer.usernames) {
          driver.usernameIndex.set(u.toLowerCase(), peer.id);
        }
        if (peer.phone) driver.phoneIndex.set(peer.phone, peer.id);
        driver.peersMap.set(peer.id, {
          ...peer,
          usernames: [...peer.usernames],
          complete: new Uint8Array(peer.complete),
        });
        driver.markDirty();
      },
      getById: (id) => driver.peersMap.get(id) ?? null,
      getByUsername: (username) => {
        const id = driver.usernameIndex.get(username.toLowerCase());
        if (id === undefined) return null;
        const ent = driver.peersMap.get(id);
        if (!ent || ent.isMin) return null;
        return ent;
      },
      getByPhone: (phone) => {
        const id = driver.phoneIndex.get(phone);
        if (id === undefined) return null;
        const ent = driver.peersMap.get(id);
        if (!ent || ent.isMin) return null;
        return ent;
      },
      deleteAll: () => {
        if (driver.peersMap.size > 0) {
          driver.peersMap.clear();
          driver.usernameIndex.clear();
          driver.phoneIndex.clear();
          driver.markDirty();
        }
      },
    };

    this.refMessages = {
      store: (peerId, chatId, msgId) => {
        let set = driver.refsMap.get(peerId);
        if (!set) {
          set = new Set();
          driver.refsMap.set(peerId, set);
        }
        const entry = `${chatId}:${msgId}`;
        if (!set.has(entry)) {
          set.add(entry);
          driver.markDirty();
        }
      },
      getByPeer: (peerId) => {
        const set = driver.refsMap.get(peerId);
        if (!set || set.size === 0) return null;
        const first = set.values().next().value as string;
        const [chatId, msgId] = first.split(':');
        return [Number(chatId), Number(msgId)];
      },
      delete: (chatId, msgIds) => {
        let changed = false;
        for (const set of driver.refsMap.values()) {
          for (const msgId of msgIds) {
            if (set.delete(`${chatId}:${msgId}`)) changed = true;
          }
        }
        if (changed) driver.markDirty();
      },
      deleteByPeer: (peerId) => {
        if (driver.refsMap.delete(peerId)) driver.markDirty();
      },
      deleteAll: () => {
        if (driver.refsMap.size > 0) {
          driver.refsMap.clear();
          driver.markDirty();
        }
      },
    };
  }
}
