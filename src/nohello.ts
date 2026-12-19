import type { Logger } from 'pino';
import { type AppConfig, isJidMonitored, normalizeIndividualJid } from './config.js';
import type { GeneratedMessage } from './llm.js';

export interface NoHelloActions {
  sendText(jid: string, text: string): Promise<void>;
}

export interface NoHelloMessageGenerator {
  generateNoHelloReply(): Promise<GeneratedMessage>;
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
  logger: Logger;
  resolveJid?: (jid: string) => string | undefined;
  scheduler?: NoHelloScheduler;
  now?: () => number;
}

const DEFAULT_SCHEDULER: NoHelloScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as NodeJS.Timeout),
};

const MAX_DRY_GREETING_CHARS = 48;
const MAX_DRY_GREETING_WORDS = 6;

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
  'como vai',
  'como ta',
  'como esta',
  'como vc ta',
  'como voce ta',
  'como vc esta',
  'como voce esta',
  'ta ai',
  'esta ai',
  'ta por ai',
  'ta livre',
  'ta podendo falar',
  'posso falar',
  'posso perguntar',
  'posso te perguntar',
  'posso te fazer uma pergunta',
  'uma duvida',
  'tenho uma duvida',
  'posso tirar uma duvida',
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
  'vc',
  'voce',
  'tu',
  'amigo',
  'amiga',
  'mano',
  'mana',
  'cara',
  'irmao',
  'bro',
  'brother',
  'parceiro',
  'parceira',
  'chefe',
  'querido',
  'querida',
  'moco',
  'moca',
  'rapaz',
  'fera',
  'lindo',
  'linda',
  'gato',
  'gata',
  'amor',
  'vida',
  'bb',
  'bebe',
  'nego',
  'nega',
  'meu',
  'minha',
  'bom',
  'bem',
]);

function normalizeGreetingText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collapseRepeats(token: string): string {
  return token.replace(/(.)\1{2,}/g, '$1');
}

/**
 * Identifica cumprimentos secos sem assunto (ex.: "oi", "bom dia",
 * "oi tudo bem?", "opa, ta ai?"). Nao dispara em respostas soltas como
 * "beleza" ou "joia" sem cumprimento de abertura.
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

  // Remove expressoes multi-palavra conhecidas (do mais longo para o mais curto)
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
  for (const rawToken of leftoverTokens) {
    const token = collapseRepeats(rawToken);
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
}

export class NoHelloGuard {
  private readonly scheduler: NoHelloScheduler;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingNoHello>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly lastTriggeredAt = new Map<string, number>();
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
   * - Se houver timer pendente, cancela (o contato mandou o assunto / outra midia).
   * - Se for cumprimento seco em chat inativo fora de cooldown, agenda o timer.
   * - Caso contrario, registra atividade normal no chat.
   */
  observeIncoming(rawJid: string, text: string | undefined, atMs = this.now()): boolean {
    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return false;
    }

    const key = this.canonicalKey(normalized);

    // Qualquer segunda mensagem do contato cancela o timer pendente
    if (this.pending.has(key)) {
      this.cancelPending(key);
      this.lastActivityAt.set(key, atMs);
      return false;
    }

    const prevActivity = this.lastActivityAt.get(key);
    const isChatIdle =
      prevActivity === undefined ||
      this.options.config.noHelloIdleMs === 0 ||
      atMs - prevActivity >= this.options.config.noHelloIdleMs;

    if (!text || !isDryGreeting(text)) {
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

    this.pending.set(key, { replyJid: rawJid, handle });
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
      const generated = await this.options.messages.generateNoHelloReply();
      if (this.stopped) {
        return;
      }
      await this.options.actions.sendText(entry.replyJid, generated.text);
      this.options.logger.info(
        { jid: maskJid(entry.replyJid), source: generated.source },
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
