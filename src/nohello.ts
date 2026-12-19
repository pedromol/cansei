import type { Logger } from 'pino';
import { type AppConfig, isJidMonitored, normalizeIndividualJid } from './config.js';
import type { GeneratedMessage } from './llm.js';

export interface NoHelloActions {
  sendText(jid: string, text: string): Promise<void>;
}

export interface NoHelloMessageGenerator {
  generateNoHelloReply(strikeCount?: number, greetingCount?: number): Promise<GeneratedMessage>;
}

export interface NoHelloStrikeStore {
  increment(contactKey: string): Promise<number | null>;
}

export interface NoHelloScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type NoHelloConfig = Pick<
  AppConfig,
  | 'noHelloEnabled'
  | 'noHelloAllowedJids'
  | 'noHelloExcludedJids'
  | 'noHelloAllowAll'
  | 'noHelloDelayMs'
  | 'noHelloIdleMs'
  | 'noHelloCooldownMs'
>;

export interface NoHelloGuardOptions {
  config: NoHelloConfig;
  actions: NoHelloActions;
  messages: NoHelloMessageGenerator;
  strikeStore?: NoHelloStrikeStore;
  logger: Logger;
  resolveJid?: (jid: string) => string | undefined;
  scheduler?: NoHelloScheduler;
  now?: () => number;
}

const DEFAULT_SCHEDULER: NoHelloScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as NodeJS.Timeout),
};

const MAX_DRY_GREETING_CHARS = 64;
const MAX_DRY_GREETING_WORDS = 9;

const OPENING_PATTERNS: readonly RegExp[] = [
  /^o+i+e*$/,
  /^o+l+a+$/,
  /^o+p+a+$/,
  /^e+a+[ei]+$/,
  /^f+a+l+a+$/,
  /^s+a+l+v+e+$/,
  /^e+i+$/,
  /^h+e+y+$/,
  /^h+e+l+o+$/,
  /^a+l+o+$/,
  /^b+d+i+a+$/,
  /^b+t+a+r+d+e+$/,
  /^b+n+o+i+t+e+$/,
  /^s+u+m+i+u+$/,
  /^s+u+m+i+d+[oa]+$/,
];

const MULTIWORD_OPENERS: readonly string[] = [
  'bom dia',
  'boa tarde',
  'boa noite',
  'e ai',
  'fala ai',
  'tudo bem',
  'tudo bom',
  'td bem',
  'td bom',
  'tudo certo',
  'td certo',
  'tudo tranquilo',
  'tudo joia',
  'tudo otimo',
  'como vai',
  'como ta',
  'como esta',
  'como vc ta',
  'como voce ta',
  'como vc esta',
  'como voce esta',
  'como estao as coisas',
  'como anda',
  'como andam as coisas',
  'e as novidades',
  'alguma novidade',
  'ta ai',
  'esta ai',
  'ta por ai',
  'ta livre',
  'ta livre agora',
  'ta online',
  'ta on',
  'ta acordado',
  'esta acordado',
  'ta ocupado',
  'ta ocupada',
  'esta ocupado',
  'esta ocupada',
  'vc ta ocupado',
  'voce ta ocupado',
  'voce esta ocupado',
  'ta trabalhando',
  'esta trabalhando',
  'pode falar',
  'pode falar agora',
  'da pra falar',
  'ta podendo falar',
  'posso falar',
  'posso perguntar',
  'posso te perguntar',
  'posso perguntar uma coisa',
  'posso te perguntar uma coisa',
  'posso fazer uma pergunta',
  'posso te fazer uma pergunta',
  'posso pedir um favor',
  'posso te pedir um favor',
  'queria te pedir um favor',
  'preciso de um favor',
  'queria te pedir uma coisa',
  'posso te pedir uma coisa',
  'uma duvida',
  'tenho uma duvida',
  'tenho uma pergunta',
  'me tira uma duvida',
  'tira uma duvida',
  'posso tirar uma duvida',
  'queria falar contigo',
  'queria falar com voce',
  'queria falar com vc',
  'preciso falar contigo',
  'preciso falar com voce',
  'preciso falar com vc',
  'queria conversar',
  'preciso conversar',
  'te chamei aqui',
  'so passando pra dar oi',
  'so passei pra dar oi',
];

const SECONDARY_FILLER_TOKENS = new Set([
  'tdb',
  'blz',
  'beleza',
  'suave',
  'joia',
  'firmeza',
  'tranks',
  'tranquilo',
  'ai',
  'aqui',
  'agora',
  'hoje',
  'hj',
  'vc',
  'voce',
  'tu',
  'e',
  'amigo',
  'amiga',
  'mano',
  'mana',
  'cara',
  'irmao',
  'irma',
  'bro',
  'brother',
  'parceiro',
  'parceira',
  'parca',
  'chefe',
  'chefia',
  'patrao',
  'patroa',
  'consagrado',
  'doutor',
  'mestre',
  'querido',
  'querida',
  'queridao',
  'moco',
  'moca',
  'rapaz',
  'fera',
  'lindo',
  'linda',
  'lindao',
  'lindona',
  'gato',
  'gata',
  'gatao',
  'gatinho',
  'gatinha',
  'principe',
  'princesa',
  'rei',
  'rainha',
  'anjo',
  'anjinho',
  'fofo',
  'fofa',
  'fofinho',
  'fofinha',
  'amor',
  'amorzinho',
  'vida',
  'bb',
  'bebe',
  'nenem',
  'nene',
  'mozao',
  'mo',
  'benzinho',
  'coracao',
  'paixao',
  'xuxu',
  'chuchu',
  'delicia',
  'gostoso',
  'gostosa',
  'nego',
  'nega',
  'meu',
  'minha',
  'bom',
  'bem',
  'pfv',
  'pedro',
  'pedrinho',
  'pedrao',
  'mol',
]);

function collapseTokenRepeats(token: string): string {
  // Colapsa 3+ letras repetidas ("diaaaa" -> "dia", "principeeeee" -> "principe")
  // e vogais duplas no final da palavra ("oii" -> "oi", "diaa" -> "dia", "boaa" -> "boa").
  return token
    .replace(/(.)\1{2,}/g, '$1')
    .replace(/([aeiou])\1+$/g, '$1');
}

function normalizeGreetingText(raw: string): string {
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return '';
  }

  return cleaned
    .split(' ')
    .map(collapseTokenRepeats)
    .join(' ');
}

/**
 * Identifica cumprimentos secos e enrolacoes sem assunto (ex.: "oi",
 * "bom dia", "oi tudo bem?", "ta ocupado?", "posso te pedir um favor?").
 * Nao dispara em respostas soltas como "beleza" ou "joia" sem abertura,
 * nem em mensagens que ja tragam um assunto concreto.
 */
export function isDryGreeting(rawText: string): boolean {
  if (typeof rawText !== 'string') {
    return false;
  }

  const normalized = normalizeGreetingText(rawText);
  if (!normalized || normalized.length > MAX_DRY_GREETING_CHARS) {
    return false;
  }

  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > MAX_DRY_GREETING_WORDS) {
    return false;
  }

  let remaining = normalized;
  let matchedOpener = false;

  const sortedMulti = [...MULTIWORD_OPENERS].sort((a, b) => b.length - a.length);
  for (const phrase of sortedMulti) {
    const regex = new RegExp(`(?:^|\\s)${phrase}(?=$|\\s)`, 'g');
    if (regex.test(remaining)) {
      matchedOpener = true;
      remaining = remaining.replace(regex, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const leftoverTokens = remaining ? remaining.split(' ').filter(Boolean) : [];
  for (const token of leftoverTokens) {
    if (OPENING_PATTERNS.some((pattern) => pattern.test(token))) {
      matchedOpener = true;
      continue;
    }
    if (SECONDARY_FILLER_TOKENS.has(token)) {
      continue;
    }
    // Sobrou alguma palavra substantiva (assunto real)
    return false;
  }

  return matchedOpener;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maskJid(jid: string): string {
  const atIndex = jid.indexOf('@');
  if (atIndex <= 4) {
    return jid;
  }
  return `${jid.slice(0, 4)}***${jid.slice(atIndex)}`;
}

interface PendingNoHello {
  replyJid: string;
  handle: unknown;
  greetingCount: number;
}

export class NoHelloGuard {
  private readonly scheduler: NoHelloScheduler;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingNoHello>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly lastTriggeredAt = new Map<string, number>();
  private readonly strikesInMemory = new Map<string, number>();
  private stopped = false;

  constructor(private readonly options: NoHelloGuardOptions) {
    this.scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
    this.now = options.now ?? (() => Date.now());
  }

  shouldMonitor(rawJid: string): string | null {
    if (!this.options.config.noHelloEnabled || this.stopped) {
      return null;
    }

    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return null;
    }

    if (
      !isJidMonitored(
        normalized,
        {
          allowedJids: this.options.config.noHelloAllowedJids,
          excludedJids: this.options.config.noHelloExcludedJids,
          allowAll: this.options.config.noHelloAllowAll,
        },
        this.options.resolveJid,
      )
    ) {
      return null;
    }

    return normalized;
  }

  /**
   * Registra atividade nossa (fromMe) no chat: cancela qualquer timer pendente
   * e marca conversa ativa para evitar disparos no meio de um papo.
   */
  observeOutgoing(rawJid: string, atMs = this.now()): void {
    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return;
    }
    const key = this.canonicalKey(normalized);
    this.cancelPending(key);
    this.lastActivityAt.set(key, atMs);
  }

  /**
   * Observa uma mensagem recebida (!fromMe) em chat 1x1.
   * - Se houver timer pendente e chegar OUTRO cumprimento seco ("oi" + "tudo bem?"),
   *   reinicia o timer (debounce) em vez de cancelar.
   * - Se chegar mensagem com assunto real ou midia, cancela o timer pendente.
   * - Se for cumprimento seco em chat inativo fora de cooldown, agenda o timer.
   */
  observeIncoming(rawJid: string, text: string | undefined, atMs = this.now()): boolean {
    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return false;
    }

    const key = this.canonicalKey(normalized);
    const isDry = Boolean(text && isDryGreeting(text));

    const existing = this.pending.get(key);
    if (existing) {
      if (isDry) {
        this.scheduler.clearTimeout(existing.handle);
        const nextCount = existing.greetingCount + 1;
        const handle = this.scheduler.setTimeout(() => {
          void this.fire(key);
        }, this.options.config.noHelloDelayMs);
        this.pending.set(key, {
          replyJid: rawJid,
          handle,
          greetingCount: nextCount,
        });
        this.options.logger.debug(
          {
            jid: maskJid(normalized),
            greetingCount: nextCount,
            delayMs: this.options.config.noHelloDelayMs,
          },
          'Novo cumprimento seco em sequencia; reiniciando timer no-hello.',
        );
        return true;
      }

      // Mensagem com assunto real ou midia chegou: cancela o timer!
      this.cancelPending(key);
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    const prevActivity = this.lastActivityAt.get(key);
    const isChatIdle =
      prevActivity === undefined ||
      this.options.config.noHelloIdleMs === 0 ||
      atMs - prevActivity >= this.options.config.noHelloIdleMs;

    if (!isDry) {
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    if (!this.shouldMonitor(rawJid)) {
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    if (!isChatIdle) {
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    const prevTrigger = this.lastTriggeredAt.get(key);
    if (
      prevTrigger !== undefined &&
      this.options.config.noHelloCooldownMs > 0 &&
      atMs - prevTrigger < this.options.config.noHelloCooldownMs
    ) {
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    const handle = this.scheduler.setTimeout(() => {
      void this.fire(key);
    }, this.options.config.noHelloDelayMs);

    this.pending.set(key, { replyJid: rawJid, handle, greetingCount: 1 });
    this.options.logger.debug(
      { jid: maskJid(normalized), delayMs: this.options.config.noHelloDelayMs },
      'Cumprimento seco detectado; aguardando assunto antes de responder.',
    );
    return true;
  }

  hasPending(rawJid: string): boolean {
    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return false;
    }
    return this.pending.has(this.canonicalKey(normalized));
  }

  stop(): void {
    this.stopped = true;
    for (const key of [...this.pending.keys()]) {
      this.cancelPending(key);
    }
  }

  private cancelPending(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) {
      return;
    }
    this.scheduler.clearTimeout(entry.handle);
    this.pending.delete(key);
  }

  private async incrementStrike(key: string): Promise<number> {
    const memNext = (this.strikesInMemory.get(key) ?? 0) + 1;
    let remoteCount: number | null = null;
    if (this.options.strikeStore) {
      try {
        remoteCount = await this.options.strikeStore.increment(key);
      } catch {
        remoteCount = null;
      }
    }
    const strikeCount = remoteCount !== null && remoteCount > 0 ? remoteCount : memNext;
    this.strikesInMemory.set(key, strikeCount);
    return strikeCount;
  }

  private async fire(key: string): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry || this.stopped) {
      return;
    }
    this.pending.delete(key);

    const nowMs = this.now();
    this.lastTriggeredAt.set(key, nowMs);
    this.lastActivityAt.set(key, nowMs);

    try {
      const strikeCount = await this.incrementStrike(key);
      const generated = await this.options.messages.generateNoHelloReply(
        strikeCount,
        entry.greetingCount,
      );
      if (this.stopped) {
        return;
      }
      await this.options.actions.sendText(entry.replyJid, generated.text);
      this.options.logger.info(
        {
          jid: maskJid(entry.replyJid),
          strikeCount,
          greetingCount: entry.greetingCount,
          source: generated.source,
        },
        'Resposta no-hello enviada apos silencio do contato.',
      );
    } catch (error) {
      this.options.logger.warn(
        { jid: maskJid(entry.replyJid), err: describeError(error) },
        'Falha ao enviar resposta no-hello.',
      );
    }
  }

  private canonicalKey(jid: string): string {
    const alt = this.options.resolveJid?.(jid);
    const normalizedAlt = alt ? normalizeIndividualJid(alt) : null;
    if (normalizedAlt && normalizedAlt.endsWith('@s.whatsapp.net')) {
      return normalizedAlt;
    }
    return jid;
  }
}
