import assert from 'node:assert/strict';
import test from 'node:test';
import pino from 'pino';
import {
  FALLBACK_CALL_REJECT_MESSAGES,
  FALLBACK_MESSAGES,
  FALLBACK_NO_HELLO_MESSAGES,
  FALLBACK_NO_HELLO_REPEAT_MESSAGES,
  FALLBACK_VIEW_ONCE_MESSAGES,
  MAX_MESSAGE_WORDS,
  MessageGenerator,
  countWords,
  hasAiIdentity,
  parseYesNoDecision,
  sanitizeAudioSummary,
  sanitizeDeletedHeader,
  sanitizeMessage,
} from '../src/llm.js';

const logger = pino({ level: 'silent' });
const first = <T,>(items: readonly T[]): T => items[0]!;

void test('mensagens fallback respeitam o limite de 18 palavras', () => {
  for (const message of FALLBACK_MESSAGES) {
    assert.ok(countWords(message) <= MAX_MESSAGE_WORDS, message);
    assert.ok(sanitizeMessage(message) !== null, message);
  }
});

void test('sanitizeMessage aceita uma frase segura e curta', () => {
  assert.equal(
    sanitizeMessage('  "Prefiro manter as mensagens temporárias ativadas."  '),
    'Prefiro manter as mensagens temporárias ativadas.',
  );
});

void test('sanitizeMessage usa apenas a primeira linha e a primeira frase', () => {
  assert.equal(
    sanitizeMessage('Prefiro manter as temporárias ativadas.\nSegunda linha.'),
    'Prefiro manter as temporárias ativadas.',
  );
});

void test('sanitizeMessage rejeita frases longas, conteudo proibido e acusacao', () => {
  const long = Array.from({ length: 26 }, (_, index) => `palavra${index}`).join(' ');
  assert.equal(sanitizeMessage(long), null);
  assert.equal(sanitizeMessage('Vou fazer uma ameaça para você.'), null);
  assert.equal(sanitizeMessage('Você desativou as mensagens de novo.'), null);
  assert.equal(sanitizeMessage('   '), null);
});

void test('MessageGenerator usa fallback quando a OpenAI nao esta configurada', async () => {
  const generator = new MessageGenerator({
    model: 'gpt-4o-mini',
    logger,
    pick: first,
  });

  const result = await generator.generate();
  assert.equal(result.source, 'fallback');
  assert.equal(result.text, FALLBACK_MESSAGES[0]);
});

void test('MessageGenerator usa a resposta valida do LLM', async () => {
  const generator = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => 'Prefiro manter as mensagens temporárias ativadas por aqui.',
  });

  const result = await generator.generate();
  assert.equal(result.source, 'llm');
  assert.equal(result.text, 'Prefiro manter as mensagens temporárias ativadas por aqui.');
});

void test('MessageGenerator cai no fallback em resposta invalida ou falha', async () => {
  const invalid = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => 'Vou te bloquear e denunciar agora mesmo.',
  });
  assert.deepEqual(await invalid.generate(), {
    text: FALLBACK_MESSAGES[0],
    source: 'fallback',
  });

  const failing = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => {
      throw new Error('timeout');
    },
  });
  assert.deepEqual(await failing.generate(), {
    text: FALLBACK_MESSAGES[0],
    source: 'fallback',
  });
});

void test('generateDeletedHeader usa LLM sanitizado e cai no fallback quando falha', async () => {
  assert.equal(
    sanitizeDeletedHeader('"*Aviso da IA:* registrei esta imagem antes da exclusão."'),
    'Aviso da IA: registrei esta imagem antes da exclusão:',
  );

  const generator = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => 'Aviso da IA: já havia registrado esta imagem antes da exclusão.',
  });

  const ok = await generator.generateDeletedHeader('esta imagem');
  assert.equal(ok.source, 'llm');
  assert.equal(ok.text, 'Aviso da IA: já havia registrado esta imagem antes da exclusão:');

  const noKey = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
  });
  const fallback = await noKey.generateDeletedHeader('este áudio');
  assert.equal(fallback.source, 'fallback');
  assert.match(fallback.text, /IA/);
  assert.match(fallback.text, /este áudio/);
  assert.ok(fallback.text.endsWith(':'));
});

void test('sanitizeAudioSummary e summarizeAudio geram resumo em topicos e degradam para null em falha', async () => {
  assert.equal(
    sanitizeAudioSummary('Aqui está o resumo:\n• Reuniao as 15h\n• Levar contrato'),
    '• Reuniao as 15h\n• Levar contrato',
  );
  assert.equal(sanitizeAudioSummary('   '), null);
  assert.equal(sanitizeAudioSummary('Erro de api_key excedida'), null);

  let receivedMaxTokens: number | undefined;
  const generator = new MessageGenerator({
    model: 'test',
    logger,
    maxTokens: 60,
    complete: async (req) => {
      receivedMaxTokens = req.maxTokens;
      return '• Pedido confirmado para amanha\n• Valor combinado em 200 reais';
    },
  });

  const summary = await generator.summarizeAudio('transcricao longa de teste');
  assert.equal(summary, '• Pedido confirmado para amanha\n• Valor combinado em 200 reais');
  assert.ok((receivedMaxTokens ?? 0) >= 350);

  const failing = new MessageGenerator({
    model: 'test',
    logger,
    complete: async () => {
      throw new Error('llm offline');
    },
  });
  assert.equal(await failing.summarizeAudio('transcricao'), null);
});

void test('generateViewOnceRejection usa LLM robotico e cai no pool de fallback quando offline', async () => {
  for (const fallbackMsg of FALLBACK_VIEW_ONCE_MESSAGES) {
    assert.ok(countWords(fallbackMsg) <= MAX_MESSAGE_WORDS, fallbackMsg);
    assert.ok(sanitizeMessage(fallbackMsg) !== null, fallbackMsg);
  }

  const withLlm = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () =>
      'Aviso automático da IA deste WhatsApp: este usuário não recebe mídias de visualização única.',
  });
  const ok = await withLlm.generateViewOnceRejection();
  assert.equal(ok.source, 'llm');
  assert.equal(
    ok.text,
    'Aviso automático da IA deste WhatsApp: este usuário não recebe mídias de visualização única.',
  );

  // Rejeita resposta com termo em ingles "view once" e cai no fallback
  const englishLeak = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () =>
      'Sistema automatizado de IA: este WhatsApp não recebe mídia view once.',
  });
  const leakFallback = await englishLeak.generateViewOnceRejection();
  assert.equal(leakFallback.source, 'fallback');
  assert.equal(leakFallback.text, FALLBACK_VIEW_ONCE_MESSAGES[0]);

  const offline = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => {
      throw new Error('omniroute offline');
    },
  });
  const fb = await offline.generateViewOnceRejection();
  assert.equal(fb.source, 'fallback');
  assert.equal(fb.text, FALLBACK_VIEW_ONCE_MESSAGES[0]);
});

void test('generateCallRejection e generateNoHelloReply usam LLM e caem nos pools de fallback', async () => {
  for (const msg of [
    ...FALLBACK_VIEW_ONCE_MESSAGES,
    ...FALLBACK_CALL_REJECT_MESSAGES,
    ...FALLBACK_NO_HELLO_MESSAGES,
    ...FALLBACK_NO_HELLO_REPEAT_MESSAGES,
  ]) {
    assert.ok(countWords(msg) <= MAX_MESSAGE_WORDS, msg);
    assert.ok(sanitizeMessage(msg) !== null, msg);
    assert.ok(hasAiIdentity(msg), `fallback deveria se identificar como IA: ${msg}`);
  }

  // Rejeita resposta do LLM que nao se identifica como IA (cai no fallback)
  const missingIdentity = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => 'Para de mandar oi seco e escreve logo o que você quer.',
  });
  const noIdNoHello = await missingIdentity.generateNoHelloReply(1);
  assert.equal(noIdNoHello.source, 'fallback');
  const noIdCall = await missingIdentity.generateCallRejection(false);
  assert.equal(noIdCall.source, 'fallback');
  const noIdViewOnce = await missingIdentity.generateViewOnceRejection();
  assert.equal(noIdViewOnce.source, 'fallback');

  const withLlm = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () =>
      'Aviso da IA deste WhatsApp: pare de ligar e escreva o que precisa.',
  });
  const callOk = await withLlm.generateCallRejection(true);
  assert.equal(callOk.source, 'llm');
  const noHelloOk = await withLlm.generateNoHelloReply();
  assert.equal(noHelloOk.source, 'llm');

  const offline = new MessageGenerator({
    model: 'test',
    logger,
    pick: first,
    complete: async () => {
      throw new Error('offline');
    },
  });
  const callFb = await offline.generateCallRejection(false);
  assert.equal(callFb.source, 'fallback');
  assert.equal(callFb.text, FALLBACK_CALL_REJECT_MESSAGES[0]);

  const noHelloFb = await offline.generateNoHelloReply(1);
  assert.equal(noHelloFb.source, 'fallback');
  assert.equal(noHelloFb.text, FALLBACK_NO_HELLO_MESSAGES[0]);

  const noHelloRepeatFb = await offline.generateNoHelloReply(2, 3);
  assert.equal(noHelloRepeatFb.source, 'fallback');
  assert.equal(noHelloRepeatFb.text, FALLBACK_NO_HELLO_REPEAT_MESSAGES[0]);
});

void test('parseYesNoDecision e judgeDryGreeting classificam SIM/NAO e degradam para null em falha', async () => {
  assert.equal(parseYesNoDecision('SIM'), true);
  assert.equal(parseYesNoDecision('sim.'), true);
  assert.equal(parseYesNoDecision('NÃO'), false);
  assert.equal(parseYesNoDecision('nao'), false);
  assert.equal(parseYesNoDecision('talvez'), null);

  const yesGen = new MessageGenerator({
    model: 'test',
    logger,
    complete: async () => 'SIM',
  });
  assert.equal(await yesGen.judgeDryGreeting('fala seu sumido, tava lembrando de vc'), true);

  const noGen = new MessageGenerator({
    model: 'test',
    logger,
    complete: async () => 'NAO',
  });
  assert.equal(await noGen.judgeDryGreeting('mandei o comprovante por email'), false);

  const offline = new MessageGenerator({
    model: 'test',
    logger,
    complete: async () => {
      throw new Error('timeout');
    },
  });
  assert.equal(await offline.judgeDryGreeting('oi sumido'), null);
});

void test('MessageGenerator respeita botName customizado nos prompts e fallbacks', async () => {
  let seenSystemPrompt = '';
  const custom = new MessageGenerator({
    model: 'test',
    botName: 'RoboTeste',
    logger,
    pick: first,
    complete: async (req) => {
      seenSystemPrompt = req.systemPrompt;
      throw new Error('offline');
    },
  });

  const fb = await custom.generateNoHelloReply(1);
  assert.equal(fb.source, 'fallback');
  assert.ok(seenSystemPrompt.includes('RoboTeste'));
  assert.ok(fb.text.includes('RoboTeste'));
  assert.ok(hasAiIdentity(fb.text));
});
