import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import pino from 'pino';
import {
  deserializeCacheEntry,
  encodeRespCommand,
  parseRedisUrl,
  RedisAntiDeleteStore,
  serializeCacheEntry,
  tryParseResp,
} from '../src/redis.js';

const silentLogger = pino({ level: 'silent' });

function parseIncomingRespArray(buf: Buffer): { args: string[]; nextOffset: number } | null {
  const parsed = tryParseResp(buf, 0);
  if (!parsed || !Array.isArray(parsed.value)) {
    return null;
  }
  const args = parsed.value.map((item) =>
    Buffer.isBuffer(item) ? item.toString('utf8') : String(item ?? ''),
  );
  return { args, nextOffset: parsed.nextOffset };
}

async function startFakeRedisServer(): Promise<{
  port: number;
  data: Map<string, { value: string; px?: number }>;
  close: () => Promise<void>;
}> {
  const data = new Map<string, { value: string; px?: number }>();
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffer: Buffer = Buffer.alloc(0);

    socket.on('close', () => {
      sockets.delete(socket);
    });

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (buffer.byteLength > 0) {
        const parsed = parseIncomingRespArray(buffer);
        if (!parsed) {
          break;
        }
        buffer = Buffer.from(buffer.subarray(parsed.nextOffset));
        const [cmdRaw, ...rest] = parsed.args;
        const cmd = (cmdRaw ?? '').toUpperCase();

        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'SET') {
          const key = rest[0] ?? '';
          const val = rest[1] ?? '';
          const pxIdx = rest.findIndex((item) => item.toUpperCase() === 'PX');
          const px = pxIdx !== -1 ? Number(rest[pxIdx + 1]) : undefined;
          data.set(key, { value: val, ...(px !== undefined ? { px } : {}) });
          socket.write('+OK\r\n');
        } else if (cmd === 'GET') {
          const key = rest[0] ?? '';
          const found = data.get(key);
          if (!found) {
            socket.write('$-1\r\n');
          } else {
            const payload = Buffer.from(found.value, 'utf8');
            socket.write(Buffer.concat([Buffer.from(`$${payload.byteLength}\r\n`), payload, Buffer.from('\r\n')]));
          }
        } else if (cmd === 'DEL') {
          const key = rest[0] ?? '';
          const deleted = data.delete(key) ? 1 : 0;
          socket.write(`:${deleted}\r\n`);
        } else {
          socket.write(`-ERR comando desconhecido ${cmd}\r\n`);
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Falha ao obter porta do servidor Redis fake.');
  }

  return {
    port: address.port,
    data,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

void test('parseRedisUrl aceita redis://, rediss://, auth e indice de db', () => {
  assert.deepEqual(parseRedisUrl('redis://godis.godis.svc:6379'), {
    host: 'godis.godis.svc',
    port: 6379,
    tls: false,
    db: 0,
  });

  assert.deepEqual(parseRedisUrl('rediss://user:pass@cache.local:6380/2'), {
    host: 'cache.local',
    port: 6380,
    tls: true,
    username: 'user',
    password: 'pass',
    db: 2,
  });

  assert.throws(() => parseRedisUrl('http://godis:6379'), /Protocolo Redis invalido/);
});

void test('encodeRespCommand e tryParseResp lidam com comandos e bulk strings binarias', () => {
  const encoded = encodeRespCommand(['SET', 'chave', 'olá mundo']);
  const parsed = tryParseResp(encoded);
  assert.ok(parsed);
  assert.equal(parsed.isError, false);
  assert.ok(Array.isArray(parsed.value));
  assert.equal(Buffer.isBuffer(parsed.value[2]) ? parsed.value[2].toString('utf8') : '', 'olá mundo');

  assert.equal(tryParseResp(Buffer.from('$-1\r\n'))?.value, null);
  assert.equal(tryParseResp(Buffer.from(':42\r\n'))?.value, 42);
  assert.equal(tryParseResp(Buffer.from('+OK\r\n'))?.value, 'OK');
  assert.equal(tryParseResp(Buffer.from('-ERR boom\r\n'))?.isError, true);
});

void test('serializeCacheEntry e deserializeCacheEntry preservam midia em Buffer', () => {
  const original = {
    jid: '5521999999999@s.whatsapp.net',
    messageId: 'IMG-1',
    content: {
      kind: 'image' as const,
      buffer: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      mimetype: 'image/png',
      caption: 'foto secreta',
    },
    receivedAt: 1_700_000_000_000,
    byteSize: 300,
  };

  const serialized = serializeCacheEntry(original);
  const restored = deserializeCacheEntry(serialized);
  assert.ok(restored);
  assert.equal(restored.jid, original.jid);
  assert.equal(restored.messageId, original.messageId);
  assert.equal(restored.content.kind, 'image');
  if (restored.content.kind === 'image') {
    assert.deepEqual(restored.content.buffer, original.content.buffer);
    assert.equal(restored.content.caption, 'foto secreta');
  }
});

void test('RedisAntiDeleteStore grava, recupera e remove no servidor RESP2 e degrada quando offline', async (t) => {
  const fake = await startFakeRedisServer();
  let nowMs = 10_000;

  const store = new RedisAntiDeleteStore({
    url: `redis://127.0.0.1:${fake.port}`,
    keyPrefix: 'cansei:test:',
    timeoutMs: 500,
    retryCooldownMs: 5_000,
    logger: silentLogger,
    now: () => nowMs,
  });

  t.after(async () => {
    await store.close();
    await fake.close();
  });

  assert.equal(await store.ping(), true);
  assert.equal(store.isOnline, true);

  const entry = {
    jid: '5521999999999@s.whatsapp.net',
    messageId: 'M1',
    content: { kind: 'text' as const, text: 'persistido no godis' },
    receivedAt: 10_000,
    byteSize: 275,
  };

  assert.equal(await store.set('5521999999999@s.whatsapp.net::M1', entry, 60_000), true);
  assert.equal(fake.data.get('cansei:test:5521999999999@s.whatsapp.net::M1')?.px, 60_000);

  const fetched = await store.get('5521999999999@s.whatsapp.net::M1');
  assert.deepEqual(fetched, entry);

  await store.delete('5521999999999@s.whatsapp.net::M1');
  assert.equal(await store.get('5521999999999@s.whatsapp.net::M1'), null);

  // Derruba o servidor Redis: operacoes devem retornar false/null sem lançar excecao
  await fake.close();
  assert.equal(await store.set('5521999999999@s.whatsapp.net::M2', entry, 60_000), false);
  assert.equal(store.isOnline, false);
  assert.equal(await store.get('5521999999999@s.whatsapp.net::M2'), null);

  // Durante o cooldown, nao tenta reconectar imediatamente
  nowMs += 1_000;
  assert.equal(await store.ping(), false);
});
