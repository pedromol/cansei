import type { Logger } from 'pino';
import { type AppConfig, isJidMonitored, normalizeChatJid } from './config.js';

export type AudioSkipReason = 'too_large' | 'download_failed';

export interface DownloadedAudio {
  buffer?: Buffer;
  skippedReason?: AudioSkipReason;
}

export interface WhisperJob {
  jid: string;
  messageId: string;
  quotedMessage: unknown;
  messageKey?: unknown;
  senderName?: string;
  participant?: string;
  mimetype?: string;
  seconds?: number;
  downloadAudio: () => Promise<DownloadedAudio>;
}

export interface WhisperTranscriptionResult {
  jid: string;
  messageId: string;
  text: string;
  transcript: string;
  summarized: boolean;
  seconds?: number;
  senderName?: string;
  participant?: string;
}

export interface WhisperActions {
  replyText(
    jid: string,
    text: string,
    quotedMessage: unknown,
    meta?: WhisperTranscriptionResult,
  ): Promise<void>;
  react?(jid: string, messageKey: unknown, emoji: string): Promise<void>;
}

export interface AudioSummarizer {
  summarizeAudio(transcript: string): Promise<string | null>;
}

export type WhisperConfig = Pick<
  AppConfig,
  | 'whisperEnabled'
  | 'whisperBaseUrl'
  | 'whisperModel'
  | 'whisperLanguage'
  | 'whisperApiKey'
  | 'whisperTimeoutMs'
  | 'whisperMaxAudioBytes'
  | 'whisperMaxQueueSize'
  | 'whisperAllowedJids'
  | 'whisperExcludedJids'
  | 'whisperAllowAll'
> & {
  whisperTriggerEmojis?: ReadonlySet<string>;
  whisperProgressReaction?: string;
  whisperSummaryMinSeconds?: number;
  whisperSummaryMinChars?: number;
};

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface WhisperTranscriberOptions {
  config: WhisperConfig;
  actions: WhisperActions;
  summarizer?: AudioSummarizer;
  logger: Logger;
  resolveJid?: (jid: string) => string | undefined;
  fetchFn?: FetchLike;
  now?: () => number;
  retryCooldownMs?: number;
}

export interface EnqueueOptions {
  /**
   * Forca o enfileiramento sob demanda (ex.: via reacao gatilho), ignorando
   * deduplicacao e resetando eventual cooldown de indisponibilidade.
   */
  force?: boolean;
}

const MAX_SEEN_IDS = 2_000;
const DEFAULT_RETRY_COOLDOWN_MS = 60_000;

class WhisperHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'WhisperHttpError';
    this.status = status;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maskJid(jid: string): string {
  const atIndex = jid.indexOf('@');
  if (atIndex <= 4) {
    return jid;
  }
  const local = jid.slice(0, atIndex);
  const domain = jid.slice(atIndex);
  return `${local.slice(0, 4)}***${local.slice(-2)}${domain}`;
}

export function extensionFromMimetype(mimetype?: string): string {
  if (!mimetype) {
    return '.ogg';
  }
  const base = mimetype.split(';')[0]?.trim().toLowerCase() ?? '';
  switch (base) {
    case 'audio/ogg':
    case 'audio/opus':
      return '.ogg';
    case 'audio/mpeg':
    case 'audio/mp3':
      return '.mp3';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
    case 'audio/aac':
      return '.m4a';
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return '.wav';
    case 'audio/webm':
      return '.webm';
    case 'audio/flac':
      return '.flac';
    default:
      return '.ogg';
  }
}

function normalizeBaseMime(mimetype?: string): string {
  if (!mimetype) {
    return 'audio/ogg';
  }
  const base = mimetype.split(';')[0]?.trim().toLowerCase();
  return base && base.length > 0 ? base : 'audio/ogg';
}

export class WhisperTranscriber {
  private readonly config: WhisperConfig;
  private readonly actions: WhisperActions;
  private readonly summarizer?: AudioSummarizer;
  private readonly logger: Logger;
  private readonly resolveJid?: (jid: string) => string | undefined;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly retryCooldownMs: number;

  private readonly queue: WhisperJob[] = [];
  private readonly seenMessageIds = new Set<string>();
  private processing = false;
  private stopped = false;
  private offlineUntil = 0;
  private activeAbort: AbortController | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(options: WhisperTranscriberOptions) {
    this.config = options.config;
    this.actions = options.actions;
    if (options.summarizer) {
      this.summarizer = options.summarizer;
    }
    this.logger = options.logger;
    if (options.resolveJid) {
      this.resolveJid = options.resolveJid;
    }
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.retryCooldownMs = options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
  }

  get enabled(): boolean {
    return this.config.whisperEnabled;
  }

  get pendingCount(): number {
    return this.queue.length + (this.processing ? 1 : 0);
  }

  isInCooldown(): boolean {
    return this.now() < this.offlineUntil;
  }

  isTriggerEmoji(emoji: string | null | undefined): boolean {
    if (!this.config.whisperEnabled || this.stopped || !emoji) {
      return false;
    }
    const trimmed = emoji.trim();
    if (!trimmed) {
      return false;
    }
    const triggers = this.config.whisperTriggerEmojis;
    return Boolean(triggers && triggers.has(trimmed));
  }

  shouldTranscribe(rawJid: string): boolean {
    if (!this.config.whisperEnabled || this.stopped || this.isInCooldown()) {
      return false;
    }

    const normalized = normalizeChatJid(rawJid);
    if (!normalized) {
      return false;
    }

    return isJidMonitored(
      normalized,
      {
        allowedJids: this.config.whisperAllowedJids,
        excludedJids: this.config.whisperExcludedJids,
        allowAll: this.config.whisperAllowAll,
      },
      this.resolveJid,
    );
  }

  enqueue(job: WhisperJob, options: EnqueueOptions = {}): boolean {
    const force = Boolean(options.force);
    if (!this.config.whisperEnabled || this.stopped) {
      return false;
    }

    if (force) {
      this.offlineUntil = 0;
    } else if (this.isInCooldown()) {
      return false;
    }

    const dedupeKey = `${job.jid}:${job.messageId}`;
    if (!force && this.seenMessageIds.has(dedupeKey)) {
      this.logger.debug(
        { jid: maskJid(job.jid), messageId: job.messageId },
        'Audio ja enfileirado anteriormente; ignorando duplicata.',
      );
      return false;
    }

    if (this.queue.length >= this.config.whisperMaxQueueSize) {
      this.logger.warn(
        {
          jid: maskJid(job.jid),
          messageId: job.messageId,
          queueSize: this.queue.length,
          maxQueueSize: this.config.whisperMaxQueueSize,
        },
        'Fila do Whisper cheia; descartando audio.',
      );
      return false;
    }

    this.trackSeen(dedupeKey);
    this.queue.push(job);
    this.logger.debug(
      {
        jid: maskJid(job.jid),
        messageId: job.messageId,
        queuePosition: this.queue.length,
        seconds: job.seconds,
      },
      'Audio adicionado a fila de transcricao do Whisper.',
    );

    if (!this.processing) {
      void this.drain();
    }

    return true;
  }

  waitForIdle(): Promise<void> {
    if (!this.processing && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (!this.processing) {
      this.notifyIdle();
    }
  }

  private trackSeen(key: string): void {
    this.seenMessageIds.add(key);
    if (this.seenMessageIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.seenMessageIds.delete(oldest);
      }
    }
  }

  private notifyIdle(): void {
    const resolvers = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  }

  private async drain(): Promise<void> {
    if (this.processing) {
      return;
    }
    this.processing = true;

    try {
      while (!this.stopped) {
        const job = this.queue.shift();
        if (!job) {
          break;
        }
        await this.processJob(job);
      }
    } finally {
      this.processing = false;
      this.notifyIdle();
    }
  }

  private async processJob(job: WhisperJob): Promise<void> {
    const startedAt = this.now();
    const maskedJid = maskJid(job.jid);

    let downloaded: DownloadedAudio;
    try {
      downloaded = await job.downloadAudio();
    } catch (error) {
      this.logger.warn(
        { jid: maskedJid, messageId: job.messageId, err: describeError(error) },
        'Falha ao baixar audio para transcricao.',
      );
      return;
    }

    if (this.stopped) {
      return;
    }

    if (!downloaded.buffer || downloaded.buffer.byteLength === 0) {
      this.logger.warn(
        {
          jid: maskedJid,
          messageId: job.messageId,
          skippedReason: downloaded.skippedReason ?? 'empty_buffer',
        },
        'Audio ignorado na fila do Whisper.',
      );
      return;
    }

    if (downloaded.buffer.byteLength > this.config.whisperMaxAudioBytes) {
      this.logger.warn(
        {
          jid: maskedJid,
          messageId: job.messageId,
          bytes: downloaded.buffer.byteLength,
          maxBytes: this.config.whisperMaxAudioBytes,
        },
        'Audio excede o tamanho maximo permitido para transcricao.',
      );
      return;
    }

    const progressEmoji = this.config.whisperProgressReaction;
    const canReact = Boolean(progressEmoji && this.actions.react && job.messageKey);
    let reacted = false;

    if (canReact) {
      try {
        await this.actions.react!(job.jid, job.messageKey, progressEmoji!);
        reacted = true;
      } catch (error) {
        this.logger.debug(
          { jid: maskedJid, messageId: job.messageId, err: describeError(error) },
          'Nao foi possivel enviar reacao de progresso no audio.',
        );
      }
    }

    let text: string;
    try {
      text = await this.transcribeBuffer(downloaded.buffer, job.mimetype);
      this.offlineUntil = 0;
    } catch (error) {
      if (reacted) {
        await this.clearReactionSafely(job.jid, job.messageKey);
      }
      if (this.stopped) {
        return;
      }
      const isClientError =
        error instanceof WhisperHttpError && error.status >= 400 && error.status < 500;
      if (isClientError) {
        this.logger.warn(
          {
            jid: maskedJid,
            messageId: job.messageId,
            durationMs: this.now() - startedAt,
            err: describeError(error),
          },
          'Whisper rejeitou o audio; ignorando mensagem.',
        );
        return;
      }

      const dropped = this.queue.length;
      this.queue.length = 0;
      this.offlineUntil = this.now() + this.retryCooldownMs;
      this.logger.warn(
        {
          jid: maskedJid,
          messageId: job.messageId,
          durationMs: this.now() - startedAt,
          droppedQueued: dropped,
          cooldownMs: this.retryCooldownMs,
          err: describeError(error),
        },
        'Whisper indisponivel; descartando fila pendente e pausando novas transcricoes temporariamente.',
      );
      return;
    }

    try {
      if (this.stopped) {
        return;
      }

      const cleaned = text.trim();
      if (!cleaned) {
        this.logger.debug(
          {
            jid: maskedJid,
            messageId: job.messageId,
            durationMs: this.now() - startedAt,
          },
          'Whisper retornou transcricao vazia; nenhum reply enviado.',
        );
        return;
      }

      let replyBody = cleaned;
      let summarized = false;
      if (this.shouldSummarize(job.seconds, cleaned.length)) {
        const summary = await this.summarizer!.summarizeAudio(cleaned);
        if (summary) {
          replyBody = summary;
          summarized = true;
        }
      }

      if (this.stopped) {
        return;
      }

      await this.actions.replyText(job.jid, replyBody, job.quotedMessage, {
        jid: job.jid,
        messageId: job.messageId,
        text: replyBody,
        transcript: cleaned,
        summarized,
        ...(job.seconds !== undefined ? { seconds: job.seconds } : {}),
        ...(job.senderName ? { senderName: job.senderName } : {}),
        ...(job.participant ? { participant: job.participant } : {}),
      });
      this.logger.info(
        {
          jid: maskedJid,
          messageId: job.messageId,
          bytes: downloaded.buffer.byteLength,
          textLength: cleaned.length,
          replyLength: replyBody.length,
          summarized,
          durationMs: this.now() - startedAt,
        },
        'Audio transcrito e entregue.',
      );
    } catch (error) {
      this.logger.error(
        {
          jid: maskedJid,
          messageId: job.messageId,
          err: describeError(error),
        },
        'Falha ao entregar transcricao do audio.',
      );
    } finally {
      if (reacted) {
        await this.clearReactionSafely(job.jid, job.messageKey);
      }
    }
  }

  private shouldSummarize(seconds: number | undefined, textLength: number): boolean {
    if (!this.summarizer) {
      return false;
    }
    const minSeconds = this.config.whisperSummaryMinSeconds ?? 0;
    const minChars = this.config.whisperSummaryMinChars ?? 0;
    if (minSeconds <= 0 && minChars <= 0) {
      return false;
    }
    if (minSeconds > 0 && seconds !== undefined && seconds >= minSeconds) {
      return true;
    }
    if (minChars > 0 && textLength >= minChars) {
      return true;
    }
    return false;
  }

  private async clearReactionSafely(jid: string, messageKey: unknown): Promise<void> {
    if (!this.actions.react || !messageKey) {
      return;
    }
    try {
      await this.actions.react(jid, messageKey, '');
    } catch {
      // Melhor esforco: falha ao limpar reacao nao deve impactar a fila.
    }
  }

  private async transcribeBuffer(buffer: Buffer, mimetype?: string): Promise<string> {
    const baseUrl = this.config.whisperBaseUrl.replace(/\/+$/, '');
    const endpoint = `${baseUrl}/v1/audio/transcriptions`;

    const ext = extensionFromMimetype(mimetype);
    const mime = normalizeBaseMime(mimetype);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `audio${ext}`);
    form.append('model', this.config.whisperModel);
    if (this.config.whisperLanguage) {
      form.append('language', this.config.whisperLanguage);
    }

    const headers: Record<string, string> = {};
    if (this.config.whisperApiKey) {
      headers.Authorization = `Bearer ${this.config.whisperApiKey}`;
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const timeout = setTimeout(() => {
      controller.abort();
    }, this.config.whisperTimeoutMs);

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodySnippet = (await response.text().catch(() => '')).slice(0, 300);
        throw new WhisperHttpError(
          response.status,
          `Whisper HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`,
        );
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const data = (await response.json()) as { text?: unknown };
        return typeof data?.text === 'string' ? data.text : '';
      }

      const raw = await response.text();
      try {
        const parsed = JSON.parse(raw) as { text?: unknown };
        if (typeof parsed?.text === 'string') {
          return parsed.text;
        }
      } catch {
        // Resposta em texto puro (response_format=text)
      }
      return raw;
    } finally {
      clearTimeout(timeout);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }
}
