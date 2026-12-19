import { randomInt } from 'node:crypto';
import OpenAI from 'openai';
import type { Logger } from 'pino';

export const MAX_MESSAGE_WORDS = 25;
export const DEFAULT_BOT_NAME = 'Cansei';

export function buildSystemPromptWarning(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase curta em português brasileiro.',
    `Identifique-se claramente como ${botName}, a inteligência artificial responsável por gerenciar este WhatsApp.`,
    'Contexto: o contato desativou as mensagens temporárias pela segunda vez.',
    'Objetivo: avisar que mensagens temporárias são obrigatórias nesta conta e que serão reativadas em instantes.',
    'Regras: máximo 22 palavras; tom educado, direto e firme; termine com ponto final.',
  ].join(' ');
}

export function buildSystemPromptFarewell(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase curta em português brasileiro.',
    `Identifique-se claramente como ${botName}, a inteligência artificial responsável por gerenciar este WhatsApp.`,
    'Contexto: o contato desativou as mensagens temporárias pela terceira vez consecutiva.',
    'Objetivo: avisar que devido à nova desativação o contato está sendo bloqueado pelo sistema.',
    'Regras: máximo 22 palavras; tom neutro, formal e definitivo; termine com ponto final.',
  ].join(' ');
}

export function buildSystemPromptDeleted(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase curta em português brasileiro para servir de título antes do conteúdo recuperado.',
    `Identifique-se claramente como ${botName}, a inteligência artificial responsável por gerenciar este WhatsApp.`,
    'Contexto: um conteúdo enviado nesta conversa foi apagado pelo remetente, mas já havia sido registrado e está sendo reenviado com transparência.',
    'Objetivo: avisar de forma clara que o conteúdo apagado já foi visto/registrado e segue abaixo.',
    'Regras: máximo 18 palavras; tom educado, transparente e direto; sem sarcasmo, sem acusação direta e sem markdown; termine com dois-pontos (:).',
  ].join(' ');
}

export function buildSystemPromptViewOnce(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase completa em português brasileiro, com tom propositalmente robótico, seco e meio rude.',
    `Apresente-se explicitamente como ${botName}, a inteligência artificial que gerencia este WhatsApp.`,
    'Contexto: o contato enviou uma foto, vídeo ou áudio de visualização única, daqueles que só abrem uma vez.',
    'Objetivo: cortar seco e avisar de forma impaciente e meio grossa que este usuário não recebe mídias de visualização única e que isso foi descartado.',
    'Regras: entre 10 e 24 palavras; use apenas português brasileiro, sem nenhum termo em inglês; sem emojis e sem markdown; termine com ponto final.',
  ].join(' ');
}

export function buildSystemPromptCallReject(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase completa em português brasileiro, com tom propositalmente robótico, seco e meio rude.',
    `Apresente-se explicitamente como ${botName}, a inteligência artificial que gerencia este WhatsApp.`,
    'Contexto: o contato tentou ligar pelo WhatsApp e a chamada acabou de ser recusada automaticamente.',
    'Objetivo: avisar de forma impaciente e seca que este usuário não atende ligações no WhatsApp e mandar escrever por texto.',
    'Regras: entre 10 e 24 palavras; use apenas português brasileiro, sem nenhum termo em inglês; sem emojis e sem markdown; termine com ponto final.',
  ].join(' ');
}

export function buildSystemPromptNoHello(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase completa em português brasileiro, com tom propositalmente robótico, seco e meio rude.',
    `Apresente-se explicitamente como ${botName}, a inteligência artificial que gerencia este WhatsApp.`,
    'Contexto: o contato mandou apenas um cumprimento ou enrolação vazia (tipo "oi", "bom dia" ou "tá aí?") e ficou em silêncio sem dizer o assunto.',
    'Objetivo: cortar a enrolação de forma impaciente e mandar a pessoa escrever logo o que quer numa mensagem só.',
    'Regras: entre 10 e 24 palavras; use apenas português brasileiro, sem nenhum termo em inglês; sem emojis e sem markdown; termine com ponto final.',
  ].join(' ');
}

export function buildSystemPromptNoHelloRepeat(botName = DEFAULT_BOT_NAME): string {
  return [
    'Escreva uma única frase completa em português brasileiro, com tom propositalmente robótico, bem seco, impaciente e ríspido.',
    `Apresente-se explicitamente como ${botName}, a inteligência artificial que gerencia este WhatsApp.`,
    'Contexto: este mesmo contato é reincidente e mandou de novo apenas cumprimento vazio ou enrolação sem escrever o assunto.',
    'Objetivo: cobrar de forma fria e irritada que já foi avisado antes e mandar escrever o assunto completo de uma vez sem enrolação.',
    'Regras: entre 10 e 24 palavras; use apenas português brasileiro, sem nenhum termo em inglês; sem emojis e sem markdown; termine com ponto final.',
  ].join(' ');
}

export const SYSTEM_PROMPT_WARNING = buildSystemPromptWarning(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_FAREWELL = buildSystemPromptFarewell(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_DELETED = buildSystemPromptDeleted(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_VIEW_ONCE = buildSystemPromptViewOnce(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_CALL_REJECT = buildSystemPromptCallReject(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_NO_HELLO = buildSystemPromptNoHello(DEFAULT_BOT_NAME);
export const SYSTEM_PROMPT_NO_HELLO_REPEAT = buildSystemPromptNoHelloRepeat(DEFAULT_BOT_NAME);

export const SYSTEM_PROMPT_NO_HELLO_JUDGE = [
  'Você classifica mensagens curtas recebidas no WhatsApp em português brasileiro.',
  'Responda APENAS "SIM" ou "NAO" (sem pontuação extra nem explicação).',
  'Responda "SIM" se a mensagem for APENAS cumprimento, saudação, elogio/apelido solto ou enrolação sem assunto concreto (ex: "oi", "bom dia príncipe", "fala seu sumido tudo na paz?", "tá ocupado?", "posso te incomodar rapidinho?", "queria falar contigo", "oi amor saudades").',
  'Responda "NAO" se a mensagem já trouxer um assunto, pedido, pergunta específica, informação concreta ou resposta curta de confirmação (ex: "beleza", "ok", "obrigado", "cheguei", "sim", "fechado", "mandei o pix").',
].join(' ');

export const SYSTEM_PROMPT_AUDIO_SUMMARY = [
  'Você resume transcrições de áudios do WhatsApp em português brasileiro.',
  'Objetivo: entregar um resumo direto e fiel em 2 a 4 tópicos curtos começando com "• ".',
  'Regras: preserve nomes, datas, valores, perguntas e pedidos importantes; não invente informações; não escreva introdução nem conclusão (sem "Aqui está o resumo:"); sem blocos de código.',
].join(' ');

const MAX_AUDIO_SUMMARY_CHARS = 1_500;
const FORBIDDEN_SUMMARY_LEAK = /api[ _-]?key|credits?|quota|pollinations|balance/i;

export const SYSTEM_PROMPT = SYSTEM_PROMPT_WARNING;

export function buildFallbackWarningMessages(botName = DEFAULT_BOT_NAME): readonly string[] {
  return [
    `Olá! Aqui é ${botName}, a IA deste WhatsApp: mensagens temporárias são obrigatórias por aqui e serão reativadas em instantes.`,
    `Aviso automático de ${botName} (IA): mensagens temporárias são padrão nesta conversa e serão reabilitadas em instantes.`,
    `Olá! Sou ${botName}, a inteligência artificial gerenciando esta conta. Mensagens temporárias são exigidas e voltarão em breve.`,
  ];
}

export function buildFallbackFarewellMessages(botName = DEFAULT_BOT_NAME): readonly string[] {
  return [
    `Aviso de ${botName} (IA): devido a desativações repetidas das mensagens temporárias, este contato foi bloqueado pelo sistema.`,
    `Aqui é ${botName}, assistente de IA desta conta. Como as mensagens temporárias foram desativadas novamente, o contato foi bloqueado.`,
    `Mensagem automática de ${botName} (IA): regras de mensagens temporárias foram descumpridas repetidamente e o contato foi bloqueado.`,
  ];
}

export function buildFallbackDeletedTemplates(
  botName = DEFAULT_BOT_NAME,
): readonly ((itemLabel: string) => string)[] {
  return [
    (itemLabel) => `Aviso de ${botName} (IA): já havia registrado ${itemLabel} antes da exclusão:`,
    (itemLabel) => `Aqui é ${botName}, IA deste WhatsApp: segue o registro de ${itemLabel} após a exclusão:`,
    (itemLabel) => `Registro automático de ${botName} (IA): ${itemLabel} antes de apagar:`,
  ];
}

export function buildFallbackViewOnceMessages(botName = DEFAULT_BOT_NAME): readonly string[] {
  return [
    `Aqui é ${botName}, IA deste WhatsApp: mídia de visualização única descartada; pare de mandar isso, este usuário não recebe esse tipo de arquivo.`,
    `${botName} (sistema automático de IA): arquivo que só abre uma vez ignorado; este usuário não recebe visualização única.`,
    `Resposta automática de ${botName} (IA): mídias de visualização única vão direto para o lixo por aqui, este usuário não recebe isso.`,
    `${botName}, IA gerenciando este WhatsApp: não mande foto, vídeo ou áudio de visualização única, este usuário não recebe esse envio.`,
  ];
}

export function buildFallbackCallRejectMessages(botName = DEFAULT_BOT_NAME): readonly string[] {
  return [
    `Aqui é ${botName}, IA deste WhatsApp: chamada recusada automaticamente; este usuário não atende ligações por aqui, escreva o que precisa.`,
    `${botName} (sistema automático de IA): ligação rejeitada sem exceção; pare de ligar e mande uma mensagem de texto direta.`,
    `Resposta automática de ${botName} (IA): este usuário não atende chamadas de voz ou vídeo no WhatsApp, digite o assunto.`,
    `${botName}, IA gerenciando esta conta: ligação bloqueada na hora; se for importante, escreva por texto em vez de ligar.`,
  ];
}

export function buildFallbackNoHelloMessages(botName = DEFAULT_BOT_NAME): readonly string[] {
  return [
    `Aqui é ${botName}, IA deste WhatsApp: sem enrolação com cumprimento vazio, escreva logo qual é o assunto.`,
    `${botName} (sistema automático de IA): ninguém tem tempo para esperar depois de um oi seco, mande logo o que você quer.`,
    `Resposta automática de ${botName} (IA): este usuário não responde só cumprimento; diga direto o motivo da mensagem.`,
    `${botName}, IA gerenciando este WhatsApp: dispense o suspense depois do oi e escreva o assunto completo de uma vez.`,
  ];
}

export function buildFallbackNoHelloRepeatMessages(
  botName = DEFAULT_BOT_NAME,
): readonly string[] {
  return [
    `Aqui é ${botName}, IA deste WhatsApp: de novo só cumprimento vazio; já avisamos antes, escreva logo o assunto de uma vez.`,
    `${botName} (sistema automático de IA): reincidência detectada; pare de mandar oi sem assunto e digite tudo numa única mensagem.`,
    `${botName}, IA gerenciando esta conta: outra vez enrolando sem dizer o motivo; mande o assunto completo ou ficará sem resposta.`,
    `Resposta automática de ${botName} (IA): já é repetido esse oi seco sem contexto, vá direto ao ponto agora.`,
  ];
}

export const FALLBACK_WARNING_MESSAGES: readonly string[] =
  buildFallbackWarningMessages(DEFAULT_BOT_NAME);
export const FALLBACK_FAREWELL_MESSAGES: readonly string[] =
  buildFallbackFarewellMessages(DEFAULT_BOT_NAME);
export const FALLBACK_DELETED_TEMPLATES: readonly ((itemLabel: string) => string)[] =
  buildFallbackDeletedTemplates(DEFAULT_BOT_NAME);
export const FALLBACK_VIEW_ONCE_MESSAGES: readonly string[] =
  buildFallbackViewOnceMessages(DEFAULT_BOT_NAME);
export const FALLBACK_CALL_REJECT_MESSAGES: readonly string[] =
  buildFallbackCallRejectMessages(DEFAULT_BOT_NAME);
export const FALLBACK_NO_HELLO_MESSAGES: readonly string[] =
  buildFallbackNoHelloMessages(DEFAULT_BOT_NAME);
export const FALLBACK_NO_HELLO_REPEAT_MESSAGES: readonly string[] =
  buildFallbackNoHelloRepeatMessages(DEFAULT_BOT_NAME);

export const FALLBACK_MESSAGES: readonly string[] = FALLBACK_WARNING_MESSAGES;

const FORBIDDEN_CONTENT =
  /bloquear|denunciar|amea[cç]a|xing|sarcas|https?:\/\/|api[ _-]?key|credits?|quota|pollinations|balance/i;

const FORBIDDEN_ACCUSATION = /voc[eê]\s+(?:desativ|remove|tir)/i;
const FORBIDDEN_VIEW_ONCE_ENGLISH = /\bview[\s_-]?once\b/i;
const AI_IDENTITY_PATTERN =
  /\b(?:ia|i\.a\.|intelig[eê]ncia artificial|rob[oô]|assistente|sistema autom[aá]tic[oa]|sistema automatizado|mensagem autom[aá]tica|resposta autom[aá]tica|bot)\b/i;

export function hasAiIdentity(text: string): boolean {
  return AI_IDENTITY_PATTERN.test(text);
}

export function parseYesNoDecision(raw: string): boolean | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();
  const firstWord = normalized.split(/[\s.,!?;:"'()\[\]]+/).find(Boolean);
  if (!firstWord) {
    return null;
  }
  if (firstWord === 'SIM' || firstWord === 'YES' || firstWord === 'TRUE') {
    return true;
  }
  if (firstWord === 'NAO' || firstWord === 'NO' || firstWord === 'FALSE') {
    return false;
  }
  return null;
}

export interface CompletionRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
}

export type CompletionFactory = (request: CompletionRequest) => Promise<string>;

export interface GeneratedMessage {
  text: string;
  source: 'llm' | 'fallback';
}

export interface MessageGeneratorOptions {
  model: string;
  botName?: string;
  logger: Logger;
  apiKey?: string;
  complete?: CompletionFactory;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  temperature?: number;
  maxTokens?: number;
  pick?: <T>(items: readonly T[]) => T;
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * Normaliza e valida a resposta do LLM. Retorna null quando a frase foge das
 * regras de seguranca, tamanho ou formato.
 */
export function sanitizeMessage(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  if (!firstLine) {
    return null;
  }

  let text = firstLine
    .replace(/^[\s"'`“”‘’]+/, '')
    .replace(/[\s"'`“”‘’]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  const firstSentence = /^[^.!?]+[.!?]/.exec(text)?.[0];
  if (firstSentence) {
    text = firstSentence.trim();
  }

  if (!text || countWords(text) > MAX_MESSAGE_WORDS) {
    return null;
  }

  if (FORBIDDEN_CONTENT.test(text) || FORBIDDEN_ACCUSATION.test(text)) {
    return null;
  }

  return text;
}

export function sanitizeDeletedHeader(raw: string): string | null {
  const sanitized = sanitizeMessage(raw);
  if (!sanitized) {
    return null;
  }

  const cleaned = sanitized
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '')
    .trim();

  if (!cleaned) {
    return null;
  }

  return cleaned.endsWith(':') ? cleaned : `${cleaned}:`;
}

export function sanitizeAudioSummary(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^```/.test(line));

  if (lines.length === 0) {
    return null;
  }

  // Remove eventual linha de introducao ("Aqui esta o resumo:", "Resumo:", "TL;DR:")
  if (
    lines.length > 1 &&
    /^(?:aqui est[aá](?:\s+o)?\s+resumo|resumo(?:\s+do\s+[aá]udio)?|tl;?dr)[:\s-]*$/i.test(lines[0]!)
  ) {
    lines.shift();
  }

  const text = lines.join('\n').trim();
  if (!text || text.length > MAX_AUDIO_SUMMARY_CHARS) {
    return null;
  }

  if (FORBIDDEN_SUMMARY_LEAK.test(text)) {
    return null;
  }

  return text;
}

export function pickFallbackDeletedHeader(
  itemLabel = 'esta mensagem',
  pick: <T>(items: readonly T[]) => T = (items) => items[randomInt(items.length)]!,
  botName = DEFAULT_BOT_NAME,
): string {
  return pick(buildFallbackDeletedTemplates(botName))(itemLabel);
}

export function pickFallbackMessage(
  kind: 'warning' | 'farewell' = 'warning',
  pick: <T>(items: readonly T[]) => T = (items) => items[randomInt(items.length)]!,
  botName = DEFAULT_BOT_NAME,
): string {
  const pool =
    kind === 'farewell'
      ? buildFallbackFarewellMessages(botName)
      : buildFallbackWarningMessages(botName);
  return pick(pool);
}

export function pickFallbackViewOnceMessage(
  pick: <T>(items: readonly T[]) => T = (items) => items[randomInt(items.length)]!,
  botName = DEFAULT_BOT_NAME,
): string {
  return pick(buildFallbackViewOnceMessages(botName));
}

export function pickFallbackCallRejectMessage(
  pick: <T>(items: readonly T[]) => T = (items) => items[randomInt(items.length)]!,
  botName = DEFAULT_BOT_NAME,
): string {
  return pick(buildFallbackCallRejectMessages(botName));
}

export function pickFallbackNoHelloMessage(
  strikeCount = 1,
  pick: <T>(items: readonly T[]) => T = (items) => items[randomInt(items.length)]!,
  botName = DEFAULT_BOT_NAME,
): string {
  const pool =
    strikeCount >= 2
      ? buildFallbackNoHelloRepeatMessages(botName)
      : buildFallbackNoHelloMessages(botName);
  return pick(pool);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export class MessageGenerator {
  private readonly complete?: CompletionFactory;
  private readonly pick: <T>(items: readonly T[]) => T;
  private readonly botName: string;

  constructor(private readonly options: MessageGeneratorOptions) {
    this.complete =
      options.complete ??
      (options.apiKey ? this.createOpenAiCompleter(options.apiKey) : undefined);
    this.pick = options.pick ?? ((items) => items[randomInt(items.length)]!);
    this.botName = options.botName?.trim() || DEFAULT_BOT_NAME;
  }

  private createOpenAiCompleter(apiKey: string): CompletionFactory {
    const client = new OpenAI({
      apiKey,
      ...(this.options.baseUrl ? { baseURL: this.options.baseUrl } : {}),
      timeout: this.options.timeoutMs ?? 8_000,
      maxRetries: this.options.maxRetries ?? 0,
    });

    return async ({ model, systemPrompt, userPrompt, maxTokens, temperature }) => {
      const completion = await client.chat.completions.create({
        model,
        temperature: temperature ?? this.options.temperature ?? 1.05,
        max_tokens: maxTokens ?? this.options.maxTokens ?? 60,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      });

      return completion.choices[0]?.message?.content ?? '';
    };
  }

  async generate(kind: 'warning' | 'farewell' = 'warning'): Promise<GeneratedMessage> {
    if (!this.complete) {
      return { text: pickFallbackMessage(kind, this.pick, this.botName), source: 'fallback' };
    }

    const systemPrompt =
      kind === 'farewell'
        ? buildSystemPromptFarewell(this.botName)
        : buildSystemPromptWarning(this.botName);

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt,
        userPrompt: 'Gere a frase agora.',
      });
      const text = sanitizeMessage(raw);
      if (text) {
        return { text, source: 'llm' };
      }
      this.options.logger.warn(
        'A resposta do LLM foi descartada por violar as regras; usando mensagem fallback.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao chamar o LLM; usando mensagem fallback.',
      );
    }

    return { text: pickFallbackMessage(kind, this.pick, this.botName), source: 'fallback' };
  }

  async generateDeletedHeader(itemLabel = 'esta mensagem'): Promise<GeneratedMessage> {
    if (!this.complete) {
      return {
        text: pickFallbackDeletedHeader(itemLabel, this.pick, this.botName),
        source: 'fallback',
      };
    }

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt: buildSystemPromptDeleted(this.botName),
        userPrompt: `Gere o título para o registro de ${itemLabel} após a exclusão.`,
      });
      const text = sanitizeDeletedHeader(raw);
      if (text) {
        return { text, source: 'llm' };
      }
      this.options.logger.warn(
        'O titulo de mensagem apagada do LLM foi descartado por violar as regras; usando fallback.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao chamar o LLM para titulo anti-delete; usando fallback.',
      );
    }

    return {
      text: pickFallbackDeletedHeader(itemLabel, this.pick, this.botName),
      source: 'fallback',
    };
  }

  async generateViewOnceRejection(): Promise<GeneratedMessage> {
    if (!this.complete) {
      return { text: pickFallbackViewOnceMessage(this.pick, this.botName), source: 'fallback' };
    }

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt: buildSystemPromptViewOnce(this.botName),
        userPrompt: 'Gere a resposta automática agora.',
      });
      const text = sanitizeMessage(raw);
      if (
        text &&
        countWords(text) >= 8 &&
        hasAiIdentity(text) &&
        !FORBIDDEN_VIEW_ONCE_ENGLISH.test(text)
      ) {
        return { text, source: 'llm' };
      }
      this.options.logger.warn(
        'Resposta de viewOnce do LLM descartada por violar as regras; usando fallback.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao chamar o LLM para aviso de viewOnce; usando fallback.',
      );
    }

    return { text: pickFallbackViewOnceMessage(this.pick, this.botName), source: 'fallback' };
  }

  async generateCallRejection(isVideo = false): Promise<GeneratedMessage> {
    if (!this.complete) {
      return { text: pickFallbackCallRejectMessage(this.pick, this.botName), source: 'fallback' };
    }

    try {
      const callKind = isVideo ? 'chamada de vídeo' : 'chamada de voz';
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt: buildSystemPromptCallReject(this.botName),
        userPrompt: `Gere a resposta automática agora para uma ${callKind} recusada.`,
      });
      const text = sanitizeMessage(raw);
      if (text && countWords(text) >= 8 && hasAiIdentity(text)) {
        return { text, source: 'llm' };
      }
      this.options.logger.warn(
        'Resposta de ligacao recusada do LLM descartada por violar as regras; usando fallback.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao chamar o LLM para aviso de ligacao recusada; usando fallback.',
      );
    }

    return { text: pickFallbackCallRejectMessage(this.pick, this.botName), source: 'fallback' };
  }

  async generateNoHelloReply(
    strikeCount = 1,
    greetingCount = 1,
  ): Promise<GeneratedMessage> {
    if (!this.complete) {
      return {
        text: pickFallbackNoHelloMessage(strikeCount, this.pick, this.botName),
        source: 'fallback',
      };
    }

    const isRepeat = strikeCount >= 2;
    const systemPrompt = isRepeat
      ? buildSystemPromptNoHelloRepeat(this.botName)
      : buildSystemPromptNoHello(this.botName);
    const userPrompt = isRepeat
      ? `Gere a resposta automática agora (esta é a ${strikeCount}ª vez que este contato faz isso${greetingCount > 1 ? `, mandando ${greetingCount} cumprimentos seguidos sem assunto` : ''}).`
      : greetingCount > 1
        ? `Gere a resposta automática agora (o contato mandou ${greetingCount} mensagens seguidas só de cumprimento sem dizer o assunto).`
        : 'Gere a resposta automática agora.';

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt,
        userPrompt,
      });
      const text = sanitizeMessage(raw);
      if (text && countWords(text) >= 8 && hasAiIdentity(text)) {
        return { text, source: 'llm' };
      }
      this.options.logger.warn(
        'Resposta no-hello do LLM descartada por violar as regras; usando fallback.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao chamar o LLM para resposta no-hello; usando fallback.',
      );
    }

    return {
      text: pickFallbackNoHelloMessage(strikeCount, this.pick, this.botName),
      source: 'fallback',
    };
  }

  async judgeDryGreeting(messageText: string): Promise<boolean | null> {
    if (!this.complete) {
      return null;
    }

    const trimmed = messageText.trim();
    if (!trimmed) {
      return null;
    }

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt: SYSTEM_PROMPT_NO_HELLO_JUDGE,
        userPrompt: `Mensagem: "${trimmed.slice(0, 200)}"`,
        maxTokens: 10,
        temperature: 0,
      });
      return parseYesNoDecision(raw);
    } catch (error) {
      this.options.logger.debug(
        { err: describeError(error) },
        'Falha ao consultar LLM juiz no-hello; seguindo com detector local.',
      );
      return null;
    }
  }

  async summarizeAudio(transcript: string): Promise<string | null> {
    if (!this.complete) {
      return null;
    }

    const trimmed = transcript.trim();
    if (!trimmed) {
      return null;
    }

    try {
      const raw = await this.complete({
        model: this.options.model,
        systemPrompt: SYSTEM_PROMPT_AUDIO_SUMMARY,
        userPrompt: trimmed,
        maxTokens: Math.max(this.options.maxTokens ?? 60, 350),
        temperature: 0.3,
      });
      const summary = sanitizeAudioSummary(raw);
      if (summary) {
        return summary;
      }
      this.options.logger.warn(
        'Resumo de audio do LLM descartado na sanitizacao; usando transcricao completa.',
      );
    } catch (error) {
      this.options.logger.warn(
        { err: describeError(error) },
        'Falha ao resumir audio longo via LLM; usando transcricao completa.',
      );
    }

    return null;
  }
}
