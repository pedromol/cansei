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

export interface NoHelloJudge {
  judgeDryGreeting(messageText: string): Promise<boolean | null>;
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
  judge?: NoHelloJudge;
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
const MAX_LLM_JUDGE_CHARS = 140;
const MAX_LLM_JUDGE_WORDS = 20;

const TRIVIAL_NON_GREETING_WORDS = new Set([
  'ok',
  'sim',
  'nao',
  'blz',
  'beleza',
  'joia',
  'suave',
  'valeu',
  'vlw',
  'obrigado',
  'obrigada',
  'obg',
  'show',
  'top',
  'fechado',
  'combinado',
  'tranquilo',
  'entendi',
  'ta',
  'certo',
  'perfeito',
  'cheguei',
  'kkk',
  'kkkk',
  'rs',
  'rsrs',
  'haha',
  'hahaha',
]);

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

export function isEligibleForLlmJudge(rawText: string): boolean {
  if (typeof rawText !== 'string') {
    return false;
  }
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > MAX_LLM_JUDGE_CHARS) {
    return false;
  }
  const normalized = normalizeGreetingText(trimmed);
  if (!normalized) {
    return false;
  }
  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > MAX_LLM_JUDGE_WORDS) {
    return false;
  }
  if (words.length === 1 && TRIVIAL_NON_GREETING_WORDS.has(words[0]!)) {
    return false;
  }
  return true;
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
  private readonly chatVersion = new Map<string, number>();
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
    this.bumpVersion(key);
    this.cancelPending(key);
    this.lastActivityAt.set(key, atMs);
  }

  /**
   * Observa uma mensagem recebida (!fromMe) em chat 1x1.
   * Modo hibrido:
   * - Fast-path local instantaneo via isDryGreeting(text).
   * - Se ambiguo/criativo (curto) e houver juiz LLM configurado, consulta a LLM
   *   em background com controle de versao (cancelado se chegar assunto ou resposta)
   *   e desconta o tempo gasto no juiz do delay de espera.
   */
  observeIncoming(rawJid: string, text: string | undefined, atMs = this.now()): boolean {
    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return false;
    }

    const key = this.canonicalKey(normalized);
    const version = this.bumpVersion(key);
    const isDry = Boolean(text && isDryGreeting(text));

    const existing = this.pending.get(key);
    if (existing) {
      if (isDry) {
        this.schedulePending(key, rawJid, existing.greetingCount + 1, this.options.config.noHelloDelayMs);
        this.options.logger.debug(
          {
            jid: maskJid(normalized),
            greetingCount: existing.greetingCount + 1,
            delayMs: this.options.config.noHelloDelayMs,
          },
          'Novo cumprimento seco em sequencia; reiniciando timer no-hello.',
        );
        return true;
      }

      // Mensagem curta durante timer pendente: consulta juiz LLM para saber se
      // ainda e enrolacao ou se ja trouxe o assunto real.
      if (text && this.options.judge && isEligibleForLlmJudge(text)) {
        const prevCount = existing.greetingCount;
        this.cancelPending(key);
        void this.judgeAndMaybeSchedule({
          key,
          normalized,
          replyJid: rawJid,
          text,
          startedAt: atMs,
          version,
          nextGreetingCount: prevCount + 1,
        });
        return false;
      }

      // Mensagem longa ou midia chegou: assunto real, cancela o timer!
      this.cancelPending(key);
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    const prevActivity = this.lastActivityAt.get(key);
    const isChatIdle =
      prevActivity === undefined ||
      this.options.config.noHelloIdleMs === 0 ||
      atMs - prevActivity >= this.options.config.noHelloIdleMs;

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

    if (isDry) {
      this.schedulePending(key, rawJid, 1, this.options.config.noHelloDelayMs);
      this.options.logger.debug(
        { jid: maskJid(normalized), delayMs: this.options.config.noHelloDelayMs, detector: 'local' },
        'Cumprimento seco detectado; aguardando assunto antes de responder.',
      );
      return true;
    }

    if (text && this.options.judge && isEligibleForLlmJudge(text)) {
      void this.judgeAndMaybeSchedule({
        key,
        normalized,
        replyJid: rawJid,
        text,
        startedAt: atMs,
        version,
        nextGreetingCount: 1,
      });
      return false;
    }

    this.lastActivityAt.set(key, atMs);
    return false;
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

  private bumpVersion(key: string): number {
    const next = (this.chatVersion.get(key) ?? 0) + 1;
    this.chatVersion.set(key, next);
    return next;
  }

  private schedulePending(
    key: string,
    replyJid: string,
    greetingCount: number,
    delayMs: number,
  ): void {
    this.cancelPending(key);
    const handle = this.scheduler.setTimeout(() => {
      void this.fire(key);
    }, delayMs);
    this.pending.set(key, { replyJid, handle, greetingCount });
  }

  private async judgeAndMaybeSchedule(params: {
    key: string;
    normalized: string;
    replyJid: string;
    text: string;
    startedAt: number;
    version: number;
    nextGreetingCount: number;
  }): Promise<void> {
    let decision: boolean | null = null;
    try {
      decision = await this.options.judge!.judgeDryGreeting(params.text);
    } catch {
      decision = null;
    }

    if (this.stopped || this.chatVersion.get(params.key) !== params.version) {
      return;
    }

    if (decision !== true) {
      this.lastActivityAt.set(params.key, params.startedAt);
      return;
    }

    const elapsedMs = Math.max(0, this.now() - params.startedAt);
    const remainingMs = Math.max(0, this.options.config.noHelloDelayMs - elapsedMs);

    this.options.logger.debug(
      {
        jid: maskJid(params.normalized),
        greetingCount: params.nextGreetingCount,
        elapsedMs,
        remainingMs,
        detector: 'llm',
      },
      'Cumprimento seco detectado pelo juiz LLM; aguardando assunto antes de responder.',
    );

    if (remainingMs === 0) {
      this.pending.set(params.key, {
        replyJid: params.replyJid,
        handle: null,
        greetingCount: params.nextGreetingCount,
      });
      await this.fire(params.key);
      return;
    }

    this.schedulePending(params.key, params.replyJid, params.nextGreetingCount, remainingMs);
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
