import assert from 'node:assert/strict';
import test from 'node:test';
import pino from 'pino';
import {
  AntiDeleteGuard,
  type AntiDeleteActions,
  type AntiDeleteConfig,
} from '../src/antidelete.js';

const silentLogger = pino({ level: 'silent' });

interface RecordedCall {
  type: string;
  jid: string;
  payload: unknown;
}

function createFakeActions(): { actions: AntiDeleteActions; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const actions: AntiDeleteActions = {
    async sendText(jid, text) {
      calls.push({ type: 'text', jid, payload: text });
    },
    async sendImage(jid, payload) {
      calls.push({ type: 'image', jid, payload });
    },
    async sendVideo(jid, payload) {
      calls.push({ type: 'video', jid, payload });
    },
    async sendAudio(jid, payload) {
      calls.push({ type: 'audio', jid, payload });
    },
    async sendSticker(jid, payload) {
      calls.push({ type: 'sticker', jid, payload });
    },
    async sendDocument(jid, payload) {
      calls.push({ type: 'document', jid, payload });
    },
    async sendLocation(jid, payload) {
      calls.push({ type: 'location', jid, payload });
    },
    async sendContacts(jid, payload) {
      calls.push({ type: 'contacts', jid, payload });
    },
  };
  return { actions, calls };
}

function createConfig(overrides: Partial<AntiDeleteConfig> = {}): AntiDeleteConfig {
  return {
    antiDeleteEnabled: true,
    antiDeleteAllowedJids: new Set(['*']),
    antiDeleteExcludedJids: new Set(),
    antiDeleteAllowAll: true,
    antiDeleteTtlMs: 48 * 60 * 60 * 1000,
    antiDeleteMaxCacheBytes: 64 * 1024 * 1024,
    antiDeleteMaxMediaBytes: 15 * 1024 * 1024,
    antiDeleteMaxMessages: 2_000,
    ...overrides,
  };
}

void test('reenvia mensagem de texto apagada no proprio chat 1-a-1', async () => {
  const { actions, calls } = createFakeActions();
  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';
  assert.equal(guard.capture(jid, 'MSG1', { kind: 'text', text: 'oi, apaguei depois' }), true);
  assert.equal(guard.stats().count, 1);

  const replayed = await guard.handleRevoke(jid, 'MSG1');
  assert.equal(replayed, true);
  assert.equal(guard.stats().count, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, 'text');
  assert.equal(calls[0]?.jid, jid);
  assert.equal(calls[0]?.payload, '🗑️ *Mensagem apagada:*\n\noi, apaguei depois');

  // Revogacao duplicada nao reenvia novamente
  const second = await guard.handleRevoke(jid, 'MSG1');
  assert.equal(second, false);
  assert.equal(calls.length, 1);
});

void test('captura grupos, ignora contatos excluidos e recurso desativado', async () => {
  const { actions, calls } = createFakeActions();
  const excludedJid = '5521888888888@s.whatsapp.net';
  const guard = new AntiDeleteGuard({
    config: createConfig({ antiDeleteExcludedJids: new Set([excludedJid]) }),
    actions,
    logger: silentLogger,
  });

  // Grupos sao capturados (nao ignorados) a menos que estejam na lista de excluidos
  assert.equal(
    guard.capture('120363000000000000@g.us', 'G1', { kind: 'text', text: 'grupo' }),
    true,
  );
  assert.equal(guard.stats().count, 1);
  // Contatos explicitamente excluidos continuam ignorados
  assert.equal(guard.capture(excludedJid, 'E1', { kind: 'text', text: 'excluido' }), false);
  assert.equal(guard.stats().count, 1);

  const disabled = new AntiDeleteGuard({
    config: createConfig({ antiDeleteEnabled: false }),
    actions,
    logger: silentLogger,
  });
  assert.equal(
    disabled.capture('5521999999999@s.whatsapp.net', 'D1', { kind: 'text', text: 'off' }),
    false,
  );
  assert.equal(calls.length, 0);
});

void test('reenvia midias (imagem, audio, sticker, documento, localizacao, contato e enquete)', async () => {
  const { actions, calls } = createFakeActions();
  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';
  const buf = Buffer.from('fake-bytes');

  guard.capture(jid, 'IMG1', {
    kind: 'image',
    buffer: buf,
    caption: 'olha isso',
    mimetype: 'image/jpeg',
  });
  guard.capture(jid, 'AUD1', {
    kind: 'audio',
    buffer: buf,
    ptt: true,
    seconds: 5,
    mimetype: 'audio/ogg; codecs=opus',
  });
  guard.capture(jid, 'STK1', { kind: 'sticker', buffer: buf, isAnimated: true });
  guard.capture(jid, 'DOC1', {
    kind: 'document',
    buffer: buf,
    mimetype: 'application/pdf',
    fileName: 'boleto.pdf',
  });
  guard.capture(jid, 'LOC1', {
    kind: 'location',
    latitude: -22.9068,
    longitude: -43.1729,
    name: 'Rio',
  });
  guard.capture(jid, 'CON1', {
    kind: 'contact',
    contacts: [{ displayName: 'Joao', vcard: 'BEGIN:VCARD\nEND:VCARD' }],
  });
  guard.capture(jid, 'POL1', {
    kind: 'poll',
    name: 'Pizza?',
    options: ['Sim', 'Nao'],
  });

  await guard.handleRevoke(jid, 'IMG1');
  await guard.handleRevoke(jid, 'AUD1');
  await guard.handleRevoke(jid, 'STK1');
  await guard.handleRevoke(jid, 'DOC1');
  await guard.handleRevoke(jid, 'LOC1');
  await guard.handleRevoke(jid, 'CON1');
  await guard.handleRevoke(jid, 'POL1');

  assert.deepEqual(
    calls.map((c) => c.type),
    ['image', 'text', 'audio', 'text', 'sticker', 'document', 'text', 'location', 'text', 'contacts', 'text'],
  );
  assert.match(String((calls[0]?.payload as { caption?: string }).caption), /olha isso/);
  assert.match(String(calls[10]?.payload), /Pizza\?/);
});

void test('respeita limite de midia e avisa quando arquivo excede limite', async () => {
  const { actions, calls } = createFakeActions();
  const guard = new AntiDeleteGuard({
    config: createConfig({ antiDeleteMaxMediaBytes: 10 }),
    actions,
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';
  guard.capture(jid, 'BIG1', {
    kind: 'video',
    buffer: Buffer.alloc(100),
    caption: 'video pesado',
  });

  await guard.handleRevoke(jid, 'BIG1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, 'text');
  assert.match(String(calls[0]?.payload), /excedeu o limite/);
  assert.match(String(calls[0]?.payload), /video pesado/);
});

void test('resolve LID <-> telefone quando revoke chega com JID alternativo', async () => {
  const { actions, calls } = createFakeActions();
  const pn = '5521999999999@s.whatsapp.net';
  const lid = '75724719411447@lid';

  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    logger: silentLogger,
    resolveJid: (jid) => (jid === lid ? pn : jid === pn ? lid : undefined),
  });

  guard.capture(lid, 'M1', { kind: 'text', text: 'enviado via lid' });
  const ok = await guard.handleRevoke(pn, 'M1');

  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.jid, pn);
  assert.match(String(calls[0]?.payload), /enviado via lid/);
});

void test('aguarda download assincrono em andamento se revoke chegar imediatamente', async () => {
  const { actions, calls } = createFakeActions();
  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';
  let finishDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => {
    finishDownload = resolve;
  });

  const capturePromise = guard.captureAsync(jid, 'FAST1', async () => {
    await downloadGate;
    return { kind: 'image', buffer: Buffer.from('img'), caption: 'rapido' };
  });

  const revokePromise = guard.handleRevoke(jid, 'FAST1');
  finishDownload();

  const [captured, replayed] = await Promise.all([capturePromise, revokePromise]);
  assert.equal(captured, true);
  assert.equal(replayed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, 'image');
});

void test('expira entradas por TTL e faz eviction FIFO por limite de mensagens e bytes', async () => {
  const { actions } = createFakeActions();
  let nowMs = 1_000;

  const guard = new AntiDeleteGuard({
    config: createConfig({
      antiDeleteTtlMs: 5_000,
      antiDeleteMaxMessages: 2,
      antiDeleteMaxCacheBytes: 1024,
    }),
    actions,
    logger: silentLogger,
    now: () => nowMs,
  });

  const jid = '5521999999999@s.whatsapp.net';
  guard.capture(jid, 'M1', { kind: 'text', text: '1' });
  guard.capture(jid, 'M2', { kind: 'text', text: '2' });
  guard.capture(jid, 'M3', { kind: 'text', text: '3' });

  // Limite de 2 mensagens deve ter removido M1
  assert.equal(guard.stats().count, 2);
  assert.equal(await guard.handleRevoke(jid, 'M1'), false);

  // Avanca alem do TTL: M2 e M3 devem expirar
  nowMs += 6_000;
  assert.equal(await guard.handleRevoke(jid, 'M2'), false);
  assert.equal(guard.stats().count, 0);
});

void test('usa titulo gerado pelo LLM quando MessageGenerator e fornecido', async () => {
  const { actions, calls } = createFakeActions();
  const requestedLabels: string[] = [];

  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    messages: {
      async generateDeletedHeader(itemLabel = 'esta mensagem') {
        requestedLabels.push(itemLabel);
        return {
          text: `Aviso da IA: já registrei ${itemLabel}:`,
          source: 'llm',
        };
      },
    },
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';
  guard.capture(jid, 'LLM1', { kind: 'text', text: 'segredo' });
  await guard.handleRevoke(jid, 'LLM1');

  assert.deepEqual(requestedLabels, ['esta mensagem']);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]?.payload,
    '🗑️ *Aviso da IA: já registrei esta mensagem:*\n\nsegredo',
  );
});

void test('usa storage principal (Godis/Redis) e faz fallback para RAM quando offline', async () => {
  const { actions, calls } = createFakeActions();
  const backing = new Map<string, import('../src/antidelete.js').AntiDeleteCacheEntry>();
  let storeOnline = true;

  const store: import('../src/antidelete.js').AntiDeleteStore = {
    async set(key, entry) {
      if (!storeOnline) {
        return false;
      }
      backing.set(key, entry);
      return true;
    },
    async get(key) {
      if (!storeOnline) {
        return null;
      }
      return backing.get(key) ?? null;
    },
    async delete(key) {
      if (storeOnline) {
        backing.delete(key);
      }
    },
  };

  const guard = new AntiDeleteGuard({
    config: createConfig(),
    actions,
    store,
    logger: silentLogger,
  });

  const jid = '5521999999999@s.whatsapp.net';

  // 1) Com Godis online: grava apenas no storage principal (RAM fica vazia)
  assert.equal(
    await guard.captureAsync(jid, 'R1', async () => ({ kind: 'text', text: 'no godis' })),
    true,
  );
  assert.equal(guard.stats().count, 0);
  assert.equal(backing.size, 1);

  assert.equal(await guard.handleRevoke(jid, 'R1'), true);
  assert.equal(backing.size, 0);
  assert.equal(calls[0]?.payload, '🗑️ *Mensagem apagada:*\n\nno godis');

  // 2) Com Godis offline: grava em RAM e consegue recuperar mesmo offline
  storeOnline = false;
  assert.equal(
    await guard.captureAsync(jid, 'R2', async () => ({ kind: 'text', text: 'na ram' })),
    true,
  );
  assert.equal(guard.stats().count, 1);
  assert.equal(backing.size, 0);

  assert.equal(await guard.handleRevoke(jid, 'R2'), true);
  assert.equal(guard.stats().count, 0);
  assert.equal(calls[1]?.payload, '🗑️ *Mensagem apagada:*\n\nna ram');

  // 3) Capturada em RAM enquanto offline, mas Godis volta antes do revoke: ainda encontra na RAM
  assert.equal(
    await guard.captureAsync(jid, 'R3', async () => ({ kind: 'text', text: 'ram antes de voltar' })),
    true,
  );
  storeOnline = true;
  assert.equal(await guard.handleRevoke(jid, 'R3'), true);
  assert.equal(calls[2]?.payload, '🗑️ *Mensagem apagada:*\n\nram antes de voltar');
});

void test('handleEdit recupera texto original, atualiza cache e notifica no Telegram (1-a-1 e grupos)', async () => {
  const { actions, calls } = createFakeActions();
  const edits: Array<{ jid: string; original: string; edited: string }> = [];

  const guard = new AntiDeleteGuard({
    config: { ...createConfig(), antiEditEnabled: true },
    actions,
    logger: silentLogger,
    notifyEdit: async (jid, original, edited) => {
      edits.push({ jid, original, edited });
    },
  });

  const dmJid = '5521999999999@s.whatsapp.net';
  guard.capture(dmJid, 'E1', { kind: 'text', text: 'texto original' });

  // getCachedEntry recupera sem remover
  const cached = await guard.getCachedEntry(dmJid, 'E1');
  assert.equal(cached?.content.kind, 'text');
  assert.equal(guard.stats().count, 1);

  // Primeira edicao notifica no Telegram (nao envia no chat) e atualiza cache
  assert.equal(await guard.handleEdit(dmJid, 'E1', 'texto editado 1'), true);
  assert.equal(calls.length, 0);
  assert.deepEqual(edits[0], {
    jid: dmJid,
    original: 'texto original',
    edited: 'texto editado 1',
  });

  // Segunda edicao recupera 'texto editado 1' (que agora e o anterior)
  assert.equal(await guard.handleEdit(dmJid, 'E1', 'texto editado 2'), true);
  assert.equal(calls.length, 0);
  assert.deepEqual(edits[1], {
    jid: dmJid,
    original: 'texto editado 1',
    edited: 'texto editado 2',
  });

  // Edicao identica e ignorada
  assert.equal(await guard.handleEdit(dmJid, 'E1', 'texto editado 2'), false);
  assert.equal(edits.length, 2);

  // Em grupo tambem notifica apenas no Telegram
  const groupJid = '120363111111111@g.us';
  guard.capture(groupJid, 'GE1', { kind: 'text', text: 'segredo no grupo' });
  assert.equal(await guard.handleEdit(groupJid, 'GE1', 'nada nao'), true);
  assert.equal(calls.length, 0);
  assert.deepEqual(edits[2], {
    jid: groupJid,
    original: 'segredo no grupo',
    edited: 'nada nao',
  });

  // Quando antiEditEnabled=false, ignora edicoes
  const disabledGuard = new AntiDeleteGuard({
    config: { ...createConfig(), antiEditEnabled: false },
    actions,
    logger: silentLogger,
  });
  disabledGuard.capture(dmJid, 'E2', { kind: 'text', text: 'antes' });
  assert.equal(await disabledGuard.handleEdit(dmJid, 'E2', 'depois'), false);
});
