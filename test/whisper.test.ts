import assert from 'node:assert/strict';
import test from 'node:test';
import pino from 'pino';
import {
  WhisperTranscriber,
  extensionFromMimetype,
  type FetchLike,
  type WhisperActions,
  type WhisperConfig,
} from '../src/whisper.js';

const silentLogger = pino({ level: 'silent' });

function makeConfig(overrides: Partial<WhisperConfig> = {}): WhisperConfig {
  return {
    whisperEnabled: true,
    whisperBaseUrl: 'http://whisper.whisper.svc:8000',
    whisperModel: 'deepdml/faster-whisper-large-v3-turbo-ct2',
    whisperLanguage: 'pt',
    whisperTimeoutMs: 10_000,
    whisperMaxAudioBytes: 5 * 1024 * 1024,
    whisperMaxQueueSize: 10,
    whisperAllowedJids: new Set(['*']),
    whisperExcludedJids: new Set(),
    whisperAllowAll: true,
    ...overrides,
  };
}

interface RecordedReply {
  jid: string;
  text: string;
  quotedMessage: unknown;
}

function makeActions(): { actions: WhisperActions; replies: RecordedReply[] } {
  const replies: RecordedReply[] = [];
  return {
    replies,
    actions: {
      async replyText(jid, text, quotedMessage) {
        replies.push({ jid, text, quotedMessage });
      },
    },
  };
}

void test('extensionFromMimetype resolve extensoes esperadas', () => {
  assert.equal(extensionFromMimetype('audio/ogg; codecs=opus'), '.ogg');
  assert.equal(extensionFromMimetype('audio/mpeg'), '.mp3');
  assert.equal(extensionFromMimetype('audio/mp4'), '.m4a');
  assert.equal(extensionFromMimetype('audio/wav'), '.wav');
  assert.equal(extensionFromMimetype('audio/webm'), '.webm');
  assert.equal(extensionFromMimetype(undefined), '.ogg');
});

void test('shouldTranscribe aceita chats individuais e grupos e respeita allowlist/exclusions', () => {
  const { actions } = makeActions();
  const transcriber = new WhisperTranscriber({
    config: makeConfig({
      whisperAllowedJids: new Set(['*']),
      whisperExcludedJids: new Set(['120363000000000@g.us', '5521999999999@s.whatsapp.net']),
      whisperAllowAll: true,
    }),
    actions,
    logger: silentLogger,
    resolveJid: (jid) => (jid === '11111111111@lid' ? '5521999999999@s.whatsapp.net' : undefined),
  });

  assert.equal(transcriber.shouldTranscribe('5521888888888@s.whatsapp.net'), true);
  assert.equal(transcriber.shouldTranscribe('120363111111111@g.us'), true);
  assert.equal(transcriber.shouldTranscribe('120363000000000@g.us'), false);
  assert.equal(transcriber.shouldTranscribe('5521999999999@s.whatsapp.net'), false);
  assert.equal(transcriber.shouldTranscribe('11111111111@lid'), false);
  assert.equal(transcriber.shouldTranscribe('status@broadcast'), false);

  const disabled = new WhisperTranscriber({
    config: makeConfig({ whisperEnabled: false }),
    actions,
    logger: silentLogger,
  });
  assert.equal(disabled.shouldTranscribe('5521888888888@s.whatsapp.net'), false);
});

void test('transcreve audio via FormData e responde em reply com texto puro', async () => {
  const { actions, replies } = makeActions();
  let capturedUrl = '';
  let capturedAuth: string | undefined;
  let capturedModel: ReturnType<FormData['get']> = null;
  let capturedLanguage: ReturnType<FormData['get']> = null;
  let capturedFileName: string | undefined;

  const fetchFn: FetchLike = async (input, init) => {
    capturedUrl = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    capturedAuth = headers?.Authorization;
    const form = init?.body as FormData;
    capturedModel = form.get('model');
    capturedLanguage = form.get('language');
    const file = form.get('file');
    if (file && typeof file !== 'string') {
      capturedFileName = file.name;
    }
    return new Response(JSON.stringify({ text: '  Ola mundo do audio!  ' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperApiKey: 'segredo-123' }),
    actions,
    logger: silentLogger,
    fetchFn,
  });

  const quoted = { key: { id: 'msg-1' } };
  const accepted = transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'msg-1',
    quotedMessage: quoted,
    mimetype: 'audio/ogg; codecs=opus',
    seconds: 4,
    downloadAudio: async () => ({ buffer: Buffer.from('fake-ogg-bytes') }),
  });

  assert.equal(accepted, true);
  await transcriber.waitForIdle();

  assert.equal(capturedUrl, 'http://whisper.whisper.svc:8000/v1/audio/transcriptions');
  assert.equal(capturedAuth, 'Bearer segredo-123');
  assert.equal(capturedModel, 'deepdml/faster-whisper-large-v3-turbo-ct2');
  assert.equal(capturedLanguage, 'pt');
  assert.equal(capturedFileName, 'audio.ogg');

  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0], {
    jid: '5521888888888@s.whatsapp.net',
    text: 'Ola mundo do audio!',
    quotedMessage: quoted,
  });
});

void test('processa a fila FIFO estritamente com concorrencia 1', async () => {
  const { actions, replies } = makeActions();
  const order: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  let callCount = 0;
  const fetchFn: FetchLike = async () => {
    callCount += 1;
    const current = callCount;
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    order.push(`start-${current}`);

    if (current === 1) {
      await firstGate;
    }

    inFlight -= 1;
    order.push(`end-${current}`);
    return new Response(JSON.stringify({ text: `texto ${current}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig(),
    actions,
    logger: silentLogger,
    fetchFn,
  });

  transcriber.enqueue({
    jid: '120363111111111@g.us',
    messageId: 'm1',
    quotedMessage: { id: 'm1' },
    downloadAudio: async () => ({ buffer: Buffer.from('a1') }),
  });
  transcriber.enqueue({
    jid: '120363111111111@g.us',
    messageId: 'm2',
    quotedMessage: { id: 'm2' },
    downloadAudio: async () => ({ buffer: Buffer.from('a2') }),
  });

  // Aguarda um microtick para o primeiro job entrar no fetch
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['start-1']);

  releaseFirst();
  await transcriber.waitForIdle();

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.deepEqual(
    replies.map((r) => r.text),
    ['texto 1', 'texto 2'],
  );
});

void test('deduplica messageId, limita tamanho da fila e continua apos erro 4xx', async () => {
  const { actions, replies } = makeActions();
  let calls = 0;

  const fetchFn: FetchLike = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('audio invalido', { status: 400 });
    }
    return new Response(JSON.stringify({ text: 'recuperado' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperMaxQueueSize: 2 }),
    actions,
    logger: silentLogger,
    fetchFn,
  });

  const job1 = {
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'dup-1',
    quotedMessage: { id: 'dup-1' },
    downloadAudio: async () => ({ buffer: Buffer.from('audio-1') }),
  };

  assert.equal(transcriber.enqueue(job1), true);
  // Duplicata ignorada
  assert.equal(transcriber.enqueue(job1), false);

  // Segundo job entra e deve rodar normalmente apos erro 400 no primeiro
  assert.equal(
    transcriber.enqueue({
      jid: '5521888888888@s.whatsapp.net',
      messageId: 'ok-2',
      quotedMessage: { id: 'ok-2' },
      downloadAudio: async () => ({ buffer: Buffer.from('audio-2') }),
    }),
    true,
  );

  await transcriber.waitForIdle();

  assert.equal(calls, 2);
  assert.equal(transcriber.isInCooldown(), false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.text, 'recuperado');
});

void test('entra em cooldown e limpa fila quando Whisper esta offline, voltando apos cooldown', async () => {
  const { actions, replies } = makeActions();
  let currentTime = 1_000_000;
  let online = false;
  let calls = 0;

  const fetchFn: FetchLike = async () => {
    calls += 1;
    if (!online) {
      throw new Error('fetch failed: ECONNREFUSED');
    }
    return new Response(JSON.stringify({ text: 'acer voltou' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig(),
    actions,
    logger: silentLogger,
    fetchFn,
    now: () => currentTime,
    retryCooldownMs: 60_000,
  });

  // Enfileira 2 audios com o Whisper offline
  assert.equal(
    transcriber.enqueue({
      jid: '5521888888888@s.whatsapp.net',
      messageId: 'off-1',
      quotedMessage: {},
      downloadAudio: async () => ({ buffer: Buffer.from('a1') }),
    }),
    true,
  );
  assert.equal(
    transcriber.enqueue({
      jid: '5521888888888@s.whatsapp.net',
      messageId: 'off-2',
      quotedMessage: {},
      downloadAudio: async () => ({ buffer: Buffer.from('a2') }),
    }),
    true,
  );

  await transcriber.waitForIdle();

  // Apenas 1 tentativa foi feita; o 2o item foi descartado e entrou em cooldown
  assert.equal(calls, 1);
  assert.equal(transcriber.isInCooldown(), true);
  assert.equal(transcriber.shouldTranscribe('5521888888888@s.whatsapp.net'), false);
  assert.equal(
    transcriber.enqueue({
      jid: '5521888888888@s.whatsapp.net',
      messageId: 'during-cooldown',
      quotedMessage: {},
      downloadAudio: async () => ({ buffer: Buffer.from('a3') }),
    }),
    false,
  );
  assert.equal(replies.length, 0);

  // Avanca o relogio alem do cooldown com o servidor online
  currentTime += 60_001;
  online = true;
  assert.equal(transcriber.isInCooldown(), false);
  assert.equal(transcriber.shouldTranscribe('5521888888888@s.whatsapp.net'), true);

  assert.equal(
    transcriber.enqueue({
      jid: '5521888888888@s.whatsapp.net',
      messageId: 'back-online',
      quotedMessage: { id: 'back-online' },
      downloadAudio: async () => ({ buffer: Buffer.from('a4') }),
    }),
    true,
  );

  await transcriber.waitForIdle();

  assert.equal(calls, 2);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.text, 'acer voltou');
});

void test('nao envia reply quando transcricao e vazia ou audio excede limite', async () => {
  const { actions, replies } = makeActions();
  const fetchFn: FetchLike = async () =>
    new Response(JSON.stringify({ text: '   ' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperMaxAudioBytes: 4 }),
    actions,
    logger: silentLogger,
    fetchFn,
  });

  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'empty-1',
    quotedMessage: {},
    downloadAudio: async () => ({ buffer: Buffer.from('ok') }),
  });
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'big-2',
    quotedMessage: {},
    downloadAudio: async () => ({ buffer: Buffer.from('grande-demais') }),
  });

  await transcriber.waitForIdle();
  assert.equal(replies.length, 0);
});

void test('envia reacao de progresso e limpa ao concluir (sucesso e erro)', async () => {
  const { actions, replies } = makeActions();
  const reactions: Array<{ jid: string; key: unknown; emoji: string }> = [];
  actions.react = async (jid, key, emoji) => {
    reactions.push({ jid, key, emoji });
  };

  let shouldFail = false;
  const fetchFn: FetchLike = async () => {
    if (shouldFail) {
      return new Response('erro', { status: 400 });
    }
    return new Response(JSON.stringify({ text: 'ok com reacao' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperProgressReaction: '⏳' }),
    actions,
    logger: silentLogger,
    fetchFn,
  });

  const key1 = { id: 'r1', remoteJid: '5521888888888@s.whatsapp.net' };
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'r1',
    quotedMessage: { key: key1 },
    messageKey: key1,
    downloadAudio: async () => ({ buffer: Buffer.from('a1') }),
  });
  await transcriber.waitForIdle();

  assert.deepEqual(
    reactions.map((r) => r.emoji),
    ['⏳', ''],
  );
  assert.equal(replies[0]?.text, 'ok com reacao');

  shouldFail = true;
  const key2 = { id: 'r2', remoteJid: '5521888888888@s.whatsapp.net' };
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'r2',
    quotedMessage: { key: key2 },
    messageKey: key2,
    downloadAudio: async () => ({ buffer: Buffer.from('a2') }),
  });
  await transcriber.waitForIdle();

  assert.deepEqual(
    reactions.map((r) => r.emoji),
    ['⏳', '', '⏳', ''],
  );
});

void test('isTriggerEmoji reconhece gatilhos e force=true ignora cooldown e deduplicacao', async () => {
  const { actions, replies } = makeActions();
  let currentTime = 1_000_000;
  let online = false;

  const fetchFn: FetchLike = async () => {
    if (!online) {
      throw new Error('ECONNREFUSED');
    }
    return new Response(JSON.stringify({ text: 'transcrito sob demanda' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperTriggerEmojis: new Set(['👂', '📝']) }),
    actions,
    logger: silentLogger,
    fetchFn,
    now: () => currentTime,
    retryCooldownMs: 60_000,
  });

  assert.equal(transcriber.isTriggerEmoji('👂'), true);
  assert.equal(transcriber.isTriggerEmoji('📝'), true);
  assert.equal(transcriber.isTriggerEmoji('👍'), false);

  const job = {
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'retry-me',
    quotedMessage: { id: 'retry-me' },
    downloadAudio: async () => ({ buffer: Buffer.from('audio') }),
  };

  // Primeira tentativa falha e ativa cooldown
  assert.equal(transcriber.enqueue(job), true);
  await transcriber.waitForIdle();
  assert.equal(transcriber.isInCooldown(), true);

  // Acer voltou durante o cooldown: reacao gatilho usa force=true e retranscreve o mesmo messageId
  online = true;
  assert.equal(transcriber.enqueue(job, { force: true }), true);
  await transcriber.waitForIdle();

  assert.equal(transcriber.isInCooldown(), false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.text, 'transcrito sob demanda');
});

void test('resume audios longos via summarizer e faz fallback para texto puro em audios curtos ou falha', async () => {
  const { actions, replies } = makeActions();
  let summarizeResult: string | null = '• Ponto 1\n• Ponto 2';
  let summarizedInputs: string[] = [];

  const transcriber = new WhisperTranscriber({
    config: makeConfig({
      whisperSummaryMinSeconds: 60,
      whisperSummaryMinChars: 500,
    }),
    actions,
    summarizer: {
      async summarizeAudio(transcript) {
        summarizedInputs.push(transcript);
        return summarizeResult;
      },
    },
    logger: silentLogger,
    fetchFn: async () =>
      new Response(JSON.stringify({ text: 'Texto completo do audio recebido.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  // 1) Audio curto (< 60s): nao chama summarizer, envia texto puro
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'short-1',
    quotedMessage: {},
    seconds: 15,
    downloadAudio: async () => ({ buffer: Buffer.from('s1') }),
  });

  // 2) Audio longo (>= 60s): chama summarizer e responde com resumo
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'long-2',
    quotedMessage: {},
    seconds: 95,
    downloadAudio: async () => ({ buffer: Buffer.from('l2') }),
  });

  await transcriber.waitForIdle();

  assert.equal(summarizedInputs.length, 1);
  assert.equal(replies[0]?.text, 'Texto completo do audio recebido.');
  assert.equal(replies[1]?.text, '• Ponto 1\n• Ponto 2');

  // 3) Audio longo mas summarizer retorna null (fallback para texto puro)
  summarizeResult = null;
  transcriber.enqueue({
    jid: '5521888888888@s.whatsapp.net',
    messageId: 'long-fallback-3',
    quotedMessage: {},
    seconds: 120,
    downloadAudio: async () => ({ buffer: Buffer.from('l3') }),
  });
  await transcriber.waitForIdle();

  assert.equal(replies[2]?.text, 'Texto completo do audio recebido.');
});

void test('repassa metadados completos da transcricao para replyText', async () => {
  let receivedMeta: unknown;
  const transcriber = new WhisperTranscriber({
    config: makeConfig({ whisperSummaryMinSeconds: 60 }),
    actions: {
      async replyText(_jid, _text, _quoted, meta) {
        receivedMeta = meta;
      },
    },
    summarizer: {
      async summarizeAudio() {
        return '• Resumo curto';
      },
    },
    logger: silentLogger,
    fetchFn: async () =>
      new Response(JSON.stringify({ text: 'Transcricao completa original.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  transcriber.enqueue({
    jid: '120363111111111@g.us',
    messageId: 'meta-1',
    quotedMessage: {},
    senderName: 'Pedro',
    participant: '5521999999999@s.whatsapp.net',
    seconds: 80,
    downloadAudio: async () => ({ buffer: Buffer.from('audio-meta') }),
  });

  await transcriber.waitForIdle();

  assert.deepEqual(receivedMeta, {
    jid: '120363111111111@g.us',
    messageId: 'meta-1',
    text: '• Resumo curto',
    transcript: 'Transcricao completa original.',
    summarized: true,
    seconds: 80,
    senderName: 'Pedro',
    participant: '5521999999999@s.whatsapp.net',
  });
});
