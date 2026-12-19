import assert from 'node:assert/strict';
import test from 'node:test';
import pino from 'pino';
import {
  NoHelloGuard,
  isDryGreeting,
  type NoHelloConfig,
  type NoHelloScheduler,
} from '../src/nohello.js';

const silentLogger = pino({ level: 'silent' });

class ManualScheduler implements NoHelloScheduler {
  private nextId = 1;
  readonly tasks = new Map<number, { fn: () => void; ms: number }>();

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { fn, ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  async runAll(): Promise<void> {
    const entries = [...this.tasks.entries()];
    this.tasks.clear();
    for (const [, task] of entries) {
      task.fn();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeConfig(overrides: Partial<NoHelloConfig> = {}): NoHelloConfig {
  return {
    noHelloEnabled: true,
    noHelloAllowedJids: new Set(['*']),
    noHelloExcludedJids: new Set(),
    noHelloAllowAll: true,
    noHelloDelayMs: 45_000,
    noHelloIdleMs: 60 * 60 * 1_000,
    noHelloCooldownMs: 12 * 60 * 60 * 1_000,
    ...overrides,
  };
}

void test('isDryGreeting detecta cumprimentos secos e ignora mensagens com assunto ou respostas soltas', () => {
  for (const dry of [
    'oi',
    'Oiiii!',
    'Olá, tudo bem?',
    'Bom dia',
    'boa tarde amigo tudo bom?',
    'opa, ta ai?',
    'eae mano blz?',
    'fala ai, posso perguntar?',
    'oi 👋',
  ]) {
    assert.equal(isDryGreeting(dry), true, `deveria detectar "${dry}"`);
  }

  for (const notDry of [
    'oi, que horas voce vem hoje?',
    'bom dia, ja fiz o pix do aluguel',
    'beleza',
    'joia',
    'suave',
    'sim',
    'obrigado',
    'tudo certo por aqui, amanha te ligo',
  ]) {
    assert.equal(isDryGreeting(notDry), false, `nao deveria detectar "${notDry}"`);
  }
});

void test('NoHelloGuard dispara apos delay quando contato fica mudo e respeita cooldown', async () => {
  let currentTime = 1_000_000;
  const scheduler = new ManualScheduler();
  const sent: Array<{ jid: string; text: string }> = [];

  const guard = new NoHelloGuard({
    config: makeConfig(),
    actions: {
      async sendText(jid, text) {
        sent.push({ jid, text });
      },
    },
    messages: {
      async generateNoHelloReply() {
        return { text: 'Fala logo o assunto.', source: 'llm' };
      },
    },
    logger: silentLogger,
    scheduler,
    now: () => currentTime,
  });

  const jid = '5521999999999@s.whatsapp.net';

  assert.equal(guard.observeIncoming(jid, 'oi tudo bem?', currentTime), true);
  assert.equal(guard.hasPending(jid), true);

  currentTime += 45_000;
  await scheduler.runAll();

  assert.equal(guard.hasPending(jid), false);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { jid, text: 'Fala logo o assunto.' });

  // Em cooldown (mesmo apos idleMs): nao agenda de novo
  currentTime += 2 * 60 * 60 * 1_000;
  assert.equal(guard.observeIncoming(jid, 'oi', currentTime), false);
  assert.equal(guard.hasPending(jid), false);
});

void test('NoHelloGuard cancela se o contato mandar o assunto ou se nos respondermos antes do delay', async () => {
  let currentTime = 1_000_000;
  const scheduler = new ManualScheduler();
  const sent: string[] = [];

  const guard = new NoHelloGuard({
    config: makeConfig(),
    actions: {
      async sendText(_jid, text) {
        sent.push(text);
      },
    },
    messages: {
      async generateNoHelloReply() {
        return { text: 'sem enrolacao', source: 'fallback' };
      },
    },
    logger: silentLogger,
    scheduler,
    now: () => currentTime,
  });

  const jid1 = '5521111111111@s.whatsapp.net';
  assert.equal(guard.observeIncoming(jid1, 'oi', currentTime), true);
  // Contato manda o assunto 10s depois -> cancela
  currentTime += 10_000;
  assert.equal(guard.observeIncoming(jid1, 'preciso daquela nota fiscal', currentTime), false);
  assert.equal(guard.hasPending(jid1), false);

  // Novo cumprimento 5 min depois (chat ainda ativo < 60min) -> nao dispara
  currentTime += 5 * 60 * 1_000;
  assert.equal(guard.observeIncoming(jid1, 'opa', currentTime), false);

  const jid2 = '5521222222222@s.whatsapp.net';
  assert.equal(guard.observeIncoming(jid2, 'bom dia', currentTime), true);
  // Nos respondemos antes do delay -> cancela
  guard.observeOutgoing(jid2, currentTime + 5_000);
  assert.equal(guard.hasPending(jid2), false);

  await scheduler.runAll();
  assert.equal(sent.length, 0);

  // Grupos sao sempre ignorados
  assert.equal(guard.observeIncoming('120363111111111@g.us', 'bom dia', currentTime), false);
});
