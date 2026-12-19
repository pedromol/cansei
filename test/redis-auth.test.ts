import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseMultiFileAuthFilename,
  RedisAuthStore,
  type AuthKeyValueBackend,
} from '../src/redis-auth.js';

class FakeKv implements AuthKeyValueBackend {
  readonly data = new Map<string, string>();
  getCalls = 0;
  setCalls = 0;
  delCalls = 0;

  async get(key: string): Promise<string | null> {
    this.getCalls += 1;
    return this.data.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.setCalls += 1;
    this.data.set(key, value);
  }

  async del(key: string): Promise<void> {
    this.delCalls += 1;
    this.data.delete(key);
  }

  async keys(pattern: string): Promise<string[]> {
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
    return [...this.data.keys()].filter((k) => k.startsWith(prefix));
  }
}

void test('parseMultiFileAuthFilename decodifica todos os tipos de arquivo do Baileys', () => {
  assert.deepEqual(parseMultiFileAuthFilename('creds.json'), { kind: 'creds' });
  assert.deepEqual(parseMultiFileAuthFilename('pre-key-101.json'), {
    kind: 'key',
    type: 'pre-key',
    id: '101',
  });
  assert.deepEqual(parseMultiFileAuthFilename('session-227508846854239.0.json'), {
    kind: 'key',
    type: 'session',
    id: '227508846854239.0',
  });
  assert.deepEqual(parseMultiFileAuthFilename('app-state-sync-key-AA__BB.json'), {
    kind: 'key',
    type: 'app-state-sync-key',
    id: 'AA/BB',
  });
  assert.deepEqual(parseMultiFileAuthFilename('app-state-sync-version-regular_high.json'), {
    kind: 'key',
    type: 'app-state-sync-version',
    id: 'regular_high',
  });
  assert.deepEqual(
    parseMultiFileAuthFilename('sender-key-120363430297350897@g.us--170961827541013--0.json'),
    {
      kind: 'key',
      type: 'sender-key',
      id: '120363430297350897@g.us::170961827541013::0',
    },
  );
  assert.deepEqual(parseMultiFileAuthFilename('sender-key-memory-12036@g.us.json'), {
    kind: 'key',
    type: 'sender-key-memory',
    id: '12036@g.us',
  });
  assert.equal(parseMultiFileAuthFilename('creds.json.bak'), null);
  assert.equal(parseMultiFileAuthFilename('creds.json.tmp'), null);
  assert.equal(parseMultiFileAuthFilename('unknown-file.txt'), null);
});

void test('RedisAuthStore inicializa, persiste e recarrega creds com codec customizado', async () => {
  const kv = new FakeKv();
  const codec = {
    replacer: (_k: string, v: unknown) => {
      if (
        v &&
        typeof v === 'object' &&
        'type' in v &&
        (v as { type?: unknown }).type === 'Buffer' &&
        'data' in v &&
        Array.isArray((v as { data?: unknown }).data)
      ) {
        return { __buf: Buffer.from((v as { data: number[] }).data).toString('base64') };
      }
      return v;
    },
    reviver: (_k: string, v: unknown) => {
      if (v && typeof v === 'object' && '__buf' in v && typeof (v as { __buf: unknown }).__buf === 'string') {
        return Buffer.from((v as { __buf: string }).__buf, 'base64');
      }
      return v;
    },
  };

  const store1 = new RedisAuthStore({ kv, keyPrefix: 'cansei:', codec });
  const creds1 = await store1.loadCreds(() => ({
    registrationId: 42,
    noiseKey: Buffer.from('abc'),
  }));
  assert.equal(creds1.registrationId, 42);
  assert.equal(kv.data.has('cansei:auth:creds'), true);

  creds1.registrationId = 99;
  await store1.saveCreds(creds1);

  const store2 = new RedisAuthStore({ kv, keyPrefix: 'cansei:', codec });
  const creds2 = await store2.loadCreds(() => ({
    registrationId: 0,
    noiseKey: Buffer.alloc(0),
  }));
  assert.equal(creds2.registrationId, 99);
  assert.ok(Buffer.isBuffer(creds2.noiseKey));
  assert.equal(creds2.noiseKey.toString('utf8'), 'abc');
});

void test('RedisAuthStore faz cache write-through de chaves Signal, delecao e clearKeys', async () => {
  const kv = new FakeKv();
  const store = new RedisAuthStore({ kv, keyPrefix: 'cansei:' });

  await store.saveCreds({ id: 'keep-me' });
  await store.setKeys({
    'pre-key': {
      '1': { private: 'p1', public: 'pub1' },
      '2': { private: 'p2', public: 'pub2' },
    },
    'app-state-sync-key': {
      'k/1': { keyData: 'xyz' },
    },
  });

  const beforeGets = kv.getCalls;
  const firstRead = await store.getKeys('pre-key', ['1', '2', 'missing']);
  assert.deepEqual(firstRead['1'], { private: 'p1', public: 'pub1' });
  assert.deepEqual(firstRead['2'], { private: 'p2', public: 'pub2' });
  assert.equal(firstRead.missing, undefined);
  // 1 e 2 vieram do cache write-through; apenas 'missing' consultou o Redis.
  assert.equal(kv.getCalls - beforeGets, 1);

  // Segunda leitura de 'missing' tambem acerta o cache negativo.
  const secondMissing = await store.getKeys('pre-key', ['missing']);
  assert.deepEqual(secondMissing, {});
  assert.equal(kv.getCalls - beforeGets, 1);

  // Transformacao aplicada em app-state-sync-key.
  const transformed = await store.getKeys('app-state-sync-key', ['k/1'], (type, val) => ({
    type,
    wrapped: val,
  }));
  assert.deepEqual(transformed['k/1'], {
    type: 'app-state-sync-key',
    wrapped: { keyData: 'xyz' },
  });

  // Delecao via null remove do Redis e do cache.
  await store.setKeys({ 'pre-key': { '2': null } });
  assert.equal(kv.data.has('cansei:auth:k:pre-key:2'), false);
  const afterDel = await store.getKeys('pre-key', ['1', '2']);
  assert.ok(afterDel['1']);
  assert.equal(afterDel['2'], undefined);

  // clearKeys limpa chaves Signal mas preserva creds.
  await store.clearKeys();
  assert.equal(kv.data.has('cansei:auth:creds'), true);
  assert.equal(kv.data.has('cansei:auth:k:pre-key:1'), false);
  assert.equal(kv.data.has('cansei:auth:k:app-state-sync-key:k/1'), false);
});
