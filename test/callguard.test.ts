import assert from 'node:assert/strict';
import test from 'node:test';
import pino from 'pino';
import { CallGuard, type CallGuardActions, type CallGuardConfig } from '../src/callguard.js';

const silentLogger = pino({ level: 'silent' });

function makeConfig(overrides: Partial<CallGuardConfig> = {}): CallGuardConfig {
  return {
    callRejectEnabled: true,
    callRejectExcludedJids: new Set(),
    callRejectCooldownMs: 60_000,
    ...overrides,
  };
}

void test('CallGuard recusa ligacao 1x1, responde e aplica cooldown de mensagem sem parar de recusar', async () => {
  let currentTime = 1_000_000;
  const rejected: Array<{ id: string; from: string }> = [];
  const texts: Array<{ jid: string; text: string }> = [];
  const notified: Array<{ jid: string; isVideo: boolean; replySent: boolean }> = [];

  const actions: CallGuardActions = {
    async rejectCall(id, from) {
      rejected.push({ id, from });
    },
    async sendText(jid, text) {
      texts.push({ jid, text });
    },
    async notifyRejected(info) {
      notified.push(info);
    },
  };

  const guard = new CallGuard({
    config: makeConfig({ callRejectCooldownMs: 60_000 }),
    actions,
    messages: {
      async generateCallRejection(isVideo) {
        return {
          text: isVideo ? 'Sem video aqui.' : 'Sem ligacao aqui.',
          source: 'llm',
        };
      },
    },
    logger: silentLogger,
    now: () => currentTime,
  });

  const jid = '5521999999999@s.whatsapp.net';

  // 1) Primeira chamada: recusa, responde e notifica
  assert.equal(
    await guard.handleCall({ id: 'c1', from: jid, status: 'offer', isVideo: false }),
    true,
  );
  assert.equal(rejected.length, 1);
  assert.equal(texts.length, 1);
  assert.equal(texts[0]?.text, 'Sem ligacao aqui.');
  assert.equal(notified[0]?.replySent, true);

  // Duplicata do mesmo call.id e ignorada
  assert.equal(
    await guard.handleCall({ id: 'c1', from: jid, status: 'offer', isVideo: false }),
    false,
  );
  assert.equal(rejected.length, 1);

  // 2) Segunda chamada 10s depois (em cooldown): continua recusando, mas nao spamma texto
  currentTime += 10_000;
  assert.equal(
    await guard.handleCall({ id: 'c2', from: jid, status: 'offer', isVideo: true }),
    true,
  );
  assert.equal(rejected.length, 2);
  assert.equal(texts.length, 1);
  assert.equal(notified[1]?.replySent, false);
  assert.equal(notified[1]?.isVideo, true);

  // 3) Terceira chamada apos cooldown: recusa e volta a responder
  currentTime += 60_001;
  assert.equal(
    await guard.handleCall({ id: 'c3', from: jid, status: 'offer', isVideo: true }),
    true,
  );
  assert.equal(rejected.length, 3);
  assert.equal(texts.length, 2);
  assert.equal(texts[1]?.text, 'Sem video aqui.');
});

void test('CallGuard ignora contatos excluidos (inclusive via LID), grupos, offline e status != offer', async () => {
  const rejected: string[] = [];
  const guard = new CallGuard({
    config: makeConfig({
      callRejectExcludedJids: new Set(['5521888888888@s.whatsapp.net']),
    }),
    actions: {
      async rejectCall(id) {
        rejected.push(id);
      },
      async sendText() {},
    },
    messages: {
      async generateCallRejection() {
        return { text: 'recusado', source: 'fallback' };
      },
    },
    logger: silentLogger,
    resolveJid: (jid) =>
      jid === '111111111111@lid' ? '5521888888888@s.whatsapp.net' : undefined,
  });

  // Excluido direto e via LID
  assert.equal(
    await guard.handleCall({ id: 'e1', from: '5521888888888@s.whatsapp.net', status: 'offer' }),
    false,
  );
  assert.equal(
    await guard.handleCall({ id: 'e2', from: '111111111111@lid', status: 'offer' }),
    false,
  );
  // Grupo, offline e status diferente de offer
  assert.equal(
    await guard.handleCall({
      id: 'g1',
      from: '5521777777777@s.whatsapp.net',
      status: 'offer',
      isGroup: true,
    }),
    false,
  );
  assert.equal(
    await guard.handleCall({
      id: 'o1',
      from: '5521777777777@s.whatsapp.net',
      status: 'offer',
      offline: true,
    }),
    false,
  );
  assert.equal(
    await guard.handleCall({
      id: 't1',
      from: '5521777777777@s.whatsapp.net',
      status: 'terminate',
    }),
    false,
  );
  assert.equal(rejected.length, 0);
});
