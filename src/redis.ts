import net from 'node:net';
import tls from 'node:tls';
import type { Logger } from 'pino';
import type { AntiDeleteCacheEntry, AntiDeleteStore, CapturedContent } from './antidelete.js';

export type RespValue = string | number | Buffer | null | RespValue[];

export interface RedisClientOptions {
  url: string;
  timeoutMs?: number;
  retryCooldownMs?: number;
  logger: Logger;
  now?: () => number;
}

export interface RedisAntiDeleteStoreOptions extends RedisClientOptions {
  keyPrefix?: string;
}

interface ParsedRedisUrl {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  db: number;
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_RETRY_COOLDOWN_MS = 15_000;
const DEFAULT_KEY_PREFIX = 'cansei:antidelete:';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Protocolo Redis invalido: ${parsed.protocol}`);
  }

  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Porta Redis invalida: ${parsed.port}`);
  }

  let db = 0;
  const trimmedPath = parsed.pathname.replace(/^\/+/, '');
  if (trimmedPath) {
    if (!/^\d+$/.test(trimmedPath)) {
      throw new Error(`Indice de banco Redis invalido: "${trimmedPath}"`);
    }
    db = Number(trimmedPath);
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

  return {
    host,
    port,
    tls: parsed.protocol === 'rediss:',
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    db,
  };
}

export function encodeRespCommand(args: Array<string | Buffer>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.byteLength}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

interface ParseResult {
  value: RespValue;
  isError: boolean;
  nextOffset: number;
}

function findCrlf(buffer: Buffer, start: number): number {
  for (let i = start; i < buffer.byteLength - 1; i += 1) {
    if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) {
      return i;
    }
  }
  return -1;
}

export function tryParseResp(buffer: Buffer, offset = 0): ParseResult | null {
  if (offset >= buffer.byteLength) {
    return null;
  }

  const prefix = buffer[offset];
  const lineEnd = findCrlf(buffer, offset + 1);
  if (lineEnd === -1) {
    return null;
  }

  const line = buffer.subarray(offset + 1, lineEnd).toString('utf8');
  const afterLine = lineEnd + 2;

  switch (prefix) {
    case 0x2b: // '+'
      return { value: line, isError: false, nextOffset: afterLine };

    case 0x2d: // '-'
      return { value: line, isError: true, nextOffset: afterLine };

    case 0x3a: { // ':'
      const num = Number(line);
      return { value: num, isError: false, nextOffset: afterLine };
    }

    case 0x24: { // '$'
      const length = Number(line);
      if (length === -1) {
        return { value: null, isError: false, nextOffset: afterLine };
      }
      if (!Number.isInteger(length) || length < 0) {
        return { value: `RESP bulk string length invalido: ${line}`, isError: true, nextOffset: afterLine };
      }
      const endOfData = afterLine + length;
      if (endOfData + 2 > buffer.byteLength) {
        return null;
      }
      const payload = Buffer.from(buffer.subarray(afterLine, endOfData));
      return { value: payload, isError: false, nextOffset: endOfData + 2 };
    }

    case 0x2a: { // '*'
      const count = Number(line);
      if (count === -1) {
        return { value: null, isError: false, nextOffset: afterLine };
      }
      if (!Number.isInteger(count) || count < 0) {
        return { value: `RESP array length invalido: ${line}`, isError: true, nextOffset: afterLine };
      }
      const items: RespValue[] = [];
      let cursor = afterLine;
      for (let i = 0; i < count; i += 1) {
        const parsedItem = tryParseResp(buffer, cursor);
        if (!parsedItem) {
          return null;
        }
        items.push(parsedItem.value);
        cursor = parsedItem.nextOffset;
      }
      return { value: items, isError: false, nextOffset: cursor };
    }

    default:
      return {
        value: `Prefixo RESP desconhecido: 0x${(prefix ?? 0).toString(16)}`,
        isError: true,
        nextOffset: afterLine,
      };
  }
}

/**
 * Cliente Redis/Godis minimalista (RESP2) sem dependencias externas, com
 * timeout por comando e circuit-breaker para degradar rapidamente para RAM.
 */
export class MinimalRedisClient {
  private readonly parsed: ParsedRedisUrl;
  private readonly timeoutMs: number;
  private readonly retryCooldownMs: number;
  private readonly now: () => number;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private connectPromise: Promise<net.Socket | tls.TLSSocket> | null = null;
  private readBuffer: Buffer = Buffer.alloc(0);
  private readonly queue: PendingCommand[] = [];
  private offlineUntil = 0;
  private online = false;
  private closed = false;

  constructor(private readonly options: RedisClientOptions) {
    this.parsed = parseRedisUrl(options.url);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryCooldownMs = options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  get isOnline(): boolean {
    return this.online;
  }

  async ping(): Promise<boolean> {
    try {
      const response = await this.command(['PING']);
      return response === 'PONG' || (Buffer.isBuffer(response) && response.toString('utf8') === 'PONG');
    } catch {
      return false;
    }
  }

  async command(args: Array<string | Buffer>): Promise<RespValue> {
    if (this.closed) {
      throw new Error('Cliente Redis encerrado.');
    }

    const currentNow = this.now();
    if (this.offlineUntil > currentNow) {
      throw new Error('Redis temporariamente indisponivel (cooldown ativo).');
    }

    try {
      const sock = await this.ensureConnected();
      const result = await this.sendOnSocket(sock, args);
      this.markOnline();
      return result;
    } catch (error) {
      this.markOffline(error);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.online = false;
    this.destroySocket(new Error('Cliente Redis encerrado.'));
  }

  private markOnline(): void {
    if (!this.online) {
      this.online = true;
      this.offlineUntil = 0;
      this.options.logger.info(
        { host: this.parsed.host, port: this.parsed.port },
        'Conexao com Redis/Godis ativa para o cache anti-delete.',
      );
    }
  }

  private markOffline(error: unknown): void {
    const wasOnline = this.online || this.offlineUntil === 0;
    this.online = false;
    this.offlineUntil = this.now() + this.retryCooldownMs;
    this.destroySocket(error instanceof Error ? error : new Error(describeError(error)));

    if (wasOnline) {
      this.options.logger.warn(
        {
          host: this.parsed.host,
          port: this.parsed.port,
          retryCooldownMs: this.retryCooldownMs,
          err: describeError(error),
        },
        'Redis/Godis indisponivel; usando cache anti-delete em RAM como fallback.',
      );
    }
  }

  private async ensureConnected(): Promise<net.Socket | tls.TLSSocket> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return this.socket;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const sock = await this.openSocket();
      this.socket = sock;
      this.readBuffer = Buffer.alloc(0);

      if (this.parsed.password) {
        const authArgs = this.parsed.username
          ? ['AUTH', this.parsed.username, this.parsed.password]
          : ['AUTH', this.parsed.password];
        await this.sendOnSocket(sock, authArgs);
      }

      if (this.parsed.db > 0) {
        await this.sendOnSocket(sock, ['SELECT', String(this.parsed.db)]);
      }

      return sock;
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  private openSocket(): Promise<net.Socket | tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = this.parsed.tls
        ? tls.connect({ host: this.parsed.host, port: this.parsed.port })
        : net.connect({ host: this.parsed.host, port: this.parsed.port });

      sock.setNoDelay(true);

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new Error(`Timeout ao conectar no Redis (${this.timeoutMs}ms).`));
        }
      }, this.timeoutMs);

      const onConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          sock.removeListener('error', onInitialError);
          this.attachSocketListeners(sock);
          resolve(sock);
        }
      };

      const onInitialError = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          reject(err);
        }
      };

      sock.once(this.parsed.tls ? 'secureConnect' : 'connect', onConnect);
      sock.once('error', onInitialError);
    });
  }

  private attachSocketListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.on('data', (chunk: Buffer) => {
      if (this.socket !== sock) {
        return;
      }
      this.readBuffer =
        this.readBuffer.byteLength === 0 ? chunk : Buffer.concat([this.readBuffer, chunk]);
      this.drainBuffer();
    });

    sock.on('error', (err: Error) => {
      if (this.socket === sock) {
        this.rejectQueue(err);
        this.socket = null;
        this.online = false;
      }
    });

    sock.on('close', () => {
      if (this.socket === sock) {
        this.rejectQueue(new Error('Conexao Redis encerrada.'));
        this.socket = null;
        this.online = false;
      }
    });
  }

  private sendOnSocket(
    sock: net.Socket | tls.TLSSocket,
    args: Array<string | Buffer>,
  ): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      const payload = encodeRespCommand(args);
      const pending: PendingCommand = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(pending);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          const timeoutErr = new Error(`Timeout em comando Redis (${this.timeoutMs}ms).`);
          this.destroySocket(timeoutErr);
          reject(timeoutErr);
        }, this.timeoutMs),
      };

      this.queue.push(pending);
      sock.write(payload, (err) => {
        if (err) {
          const idx = this.queue.indexOf(pending);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          clearTimeout(pending.timer);
          reject(err);
        }
      });
    });
  }

  private drainBuffer(): void {
    let offset = 0;
    while (offset < this.readBuffer.byteLength) {
      const parsed = tryParseResp(this.readBuffer, offset);
      if (!parsed) {
        break;
      }
      offset = parsed.nextOffset;
      const pending = this.queue.shift();
      if (!pending) {
        continue;
      }
      clearTimeout(pending.timer);
      if (parsed.isError) {
        pending.reject(new Error(String(parsed.value)));
      } else {
        pending.resolve(parsed.value);
      }
    }

    if (offset > 0) {
      this.readBuffer =
        offset >= this.readBuffer.byteLength
          ? Buffer.alloc(0)
          : Buffer.from(this.readBuffer.subarray(offset));
    }
  }

  private rejectQueue(error: Error): void {
    while (this.queue.length > 0) {
      const pending = this.queue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    }
  }

  private destroySocket(error: Error): void {
    const sock = this.socket;
    this.socket = null;
    this.readBuffer = Buffer.alloc(0);
    this.rejectQueue(error);
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }
}

interface SerializedCacheEntry {
  jid: string;
  messageId: string;
  content: Record<string, unknown>;
  receivedAt: number;
  byteSize: number;
}

function serializeContent(content: CapturedContent): Record<string, unknown> {
  switch (content.kind) {
    case 'image':
    case 'video':
    case 'audio':
    case 'sticker':
    case 'document': {
      const { buffer, ...rest } = content;
      return {
        ...rest,
        ...(buffer ? { bufferBase64: buffer.toString('base64') } : {}),
      };
    }
    default:
      return { ...content };
  }
}

function deserializeContent(raw: Record<string, unknown>): CapturedContent | null {
  const kind = raw.kind;
  if (typeof kind !== 'string') {
    return null;
  }

  switch (kind) {
    case 'image':
    case 'video':
    case 'audio':
    case 'sticker':
    case 'document': {
      const { bufferBase64, ...rest } = raw;
      const buffer =
        typeof bufferBase64 === 'string' ? Buffer.from(bufferBase64, 'base64') : undefined;
      return {
        ...rest,
        ...(buffer ? { buffer } : {}),
      } as CapturedContent;
    }
    case 'text':
    case 'location':
    case 'contact':
    case 'poll':
    case 'unknown':
      return raw as unknown as CapturedContent;
    default:
      return null;
  }
}

export function serializeCacheEntry(entry: AntiDeleteCacheEntry): string {
  const payload: SerializedCacheEntry = {
    jid: entry.jid,
    messageId: entry.messageId,
    content: serializeContent(entry.content),
    receivedAt: entry.receivedAt,
    byteSize: entry.byteSize,
  };
  return JSON.stringify(payload);
}

export function deserializeCacheEntry(raw: Buffer | string): AntiDeleteCacheEntry | null {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    const parsed = JSON.parse(text) as Partial<SerializedCacheEntry>;
    if (
      !parsed ||
      typeof parsed.jid !== 'string' ||
      typeof parsed.messageId !== 'string' ||
      typeof parsed.receivedAt !== 'number' ||
      typeof parsed.byteSize !== 'number' ||
      !parsed.content ||
      typeof parsed.content !== 'object'
    ) {
      return null;
    }

    const content = deserializeContent(parsed.content as Record<string, unknown>);
    if (!content) {
      return null;
    }

    return {
      jid: parsed.jid,
      messageId: parsed.messageId,
      content,
      receivedAt: parsed.receivedAt,
      byteSize: parsed.byteSize,
    };
  } catch {
    return null;
  }
}

/**
 * Storage principal para o cache anti-delete backed por Redis/Godis.
 * Retorna false/null em caso de indisponibilidade para que o AntiDeleteGuard
 * faca fallback transparente para RAM.
 */
export class RedisAntiDeleteStore implements AntiDeleteStore {
  private readonly client: MinimalRedisClient;
  private readonly keyPrefix: string;

  constructor(private readonly options: RedisAntiDeleteStoreOptions) {
    this.client = new MinimalRedisClient(options);
    this.keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
  }

  get isOnline(): boolean {
    return this.client.isOnline;
  }

  async ping(): Promise<boolean> {
    return this.client.ping();
  }

  async set(key: string, entry: AntiDeleteCacheEntry, ttlMs: number): Promise<boolean> {
    try {
      const ttl = Math.max(1_000, Math.floor(ttlMs));
      const serialized = serializeCacheEntry(entry);
      const response = await this.client.command([
        'SET',
        `${this.keyPrefix}${key}`,
        serialized,
        'PX',
        String(ttl),
      ]);
      return response === 'OK' || (Buffer.isBuffer(response) && response.toString('utf8') === 'OK');
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<AntiDeleteCacheEntry | null> {
    try {
      const response = await this.client.command(['GET', `${this.keyPrefix}${key}`]);
      if (response === null) {
        return null;
      }
      if (Buffer.isBuffer(response) || typeof response === 'string') {
        return deserializeCacheEntry(response);
      }
      return null;
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.command(['DEL', `${this.keyPrefix}${key}`]);
    } catch {
      // Melhor esforco: se o Redis cair durante a delecao, o TTL expira a chave.
    }
  }

  /**
   * Incrementa um contador simples usando apenas GET + SET PX (compativel com
   * qualquer servidor RESP2 minimalista como o Godis). Retorna null se offline.
   */
  async incrementCounter(fullKey: string, ttlMs: number): Promise<number | null> {
    try {
      const currentRaw = await this.client.command(['GET', fullKey]);
      let current = 0;
      if (typeof currentRaw === 'string' || Buffer.isBuffer(currentRaw)) {
        const parsed = Number.parseInt(currentRaw.toString('utf8'), 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          current = parsed;
        }
      } else if (typeof currentRaw === 'number' && Number.isFinite(currentRaw) && currentRaw > 0) {
        current = Math.floor(currentRaw);
      }

      const next = current + 1;
      const ttl = Math.max(1_000, Math.floor(ttlMs));
      const setRes = await this.client.command(['SET', fullKey, String(next), 'PX', String(ttl)]);
      if (setRes === 'OK' || (Buffer.isBuffer(setRes) && setRes.toString('utf8') === 'OK')) {
        return next;
      }
      return null;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export interface RedisKeyValueStoreOptions {
  url: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  logger: Logger;
  now?: () => number;
}

/**
 * Cliente KV sobre Redis/Godis voltado para armazenamento principal
 * (auth do Baileys, estado do guard e auditoria). Usa cooldown zero e
 * retries curtos para tolerar eleicoes rapidas do Raft sem perder operacoes.
 */
export class RedisKeyValueStore {
  private readonly client: MinimalRedisClient;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: RedisKeyValueStoreOptions) {
    this.client = new MinimalRedisClient({
      url: options.url,
      timeoutMs: Math.max(options.timeoutMs ?? 5_000, 5_000),
      retryCooldownMs: 0,
      logger: options.logger,
      ...(options.now ? { now: options.now } : {}),
    });
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 300);
  }

  async ping(): Promise<boolean> {
    return this.client.ping();
  }

  async get(key: string): Promise<string | null> {
    const response = await this.execWithRetry(['GET', key]);
    if (response === null) {
      return null;
    }
    if (Buffer.isBuffer(response)) {
      return response.toString('utf8');
    }
    if (typeof response === 'string') {
      return response;
    }
    return String(response);
  }

  async set(key: string, value: string): Promise<void> {
    const response = await this.execWithRetry(['SET', key, value]);
    const ok =
      response === 'OK' || (Buffer.isBuffer(response) && response.toString('utf8') === 'OK');
    if (!ok) {
      throw new Error(`Resposta inesperada no SET "${key}": ${String(response)}`);
    }
  }

  async del(key: string): Promise<void> {
    await this.execWithRetry(['DEL', key]);
  }

  async keys(pattern: string): Promise<string[]> {
    const response = await this.execWithRetry(['KEYS', pattern]);
    if (!Array.isArray(response)) {
      return [];
    }
    const result: string[] = [];
    for (const item of response) {
      if (Buffer.isBuffer(item)) {
        result.push(item.toString('utf8'));
      } else if (typeof item === 'string') {
        result.push(item);
      }
    }
    return result;
  }

  async appendList(key: string, value: string, maxItems: number): Promise<void> {
    await this.execWithRetry(['RPUSH', key, value]);
    if (maxItems > 0) {
      await this.execWithRetry(['LTRIM', key, String(-maxItems), '-1']);
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async execWithRetry(args: Array<string | Buffer>): Promise<RespValue> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.client.command(args);
      } catch (error) {
        lastError = error;
        if (attempt < this.maxRetries && this.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * (attempt + 1)));
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(describeError(lastError));
  }
}
