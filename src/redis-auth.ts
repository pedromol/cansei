export interface AuthKeyValueBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
  keys(pattern: string): Promise<string[]>;
}

export interface JsonCodec {
  replacer?: (key: string, value: unknown) => unknown;
  reviver?: (key: string, value: unknown) => unknown;
}

export interface RedisAuthStoreOptions {
  kv: AuthKeyValueBackend;
  keyPrefix?: string;
  codec?: JsonCodec;
}

export type ParsedAuthFilename =
  | { kind: 'creds' }
  | { kind: 'key'; type: string; id: string };

const KNOWN_AUTH_TYPES = [
  'app-state-sync-version',
  'app-state-sync-key',
  'sender-key-memory',
  'sender-key',
  'message-secret',
  'identity-key',
  'device-list',
  'lid-mapping',
  'pre-key',
  'session',
  'tctoken',
] as const;

/**
 * Converte o nome de um arquivo gerado pelo `useMultiFileAuthState` do Baileys
 * para o par logico `(type, id)` usado no armazenamento em Redis/Godis.
 *
 * Reverte exatamente a codificacao `fixFileName` do Baileys:
 * - `sender-key`: `--` volta a ser `::`
 * - `app-state-sync-key`: `__` volta a ser `/`
 */
export function parseMultiFileAuthFilename(filename: string): ParsedAuthFilename | null {
  if (filename === 'creds.json') {
    return { kind: 'creds' };
  }
  if (!filename.endsWith('.json') || filename.endsWith('.tmp') || filename.endsWith('.bak')) {
    return null;
  }

  for (const type of KNOWN_AUTH_TYPES) {
    const prefix = `${type}-`;
    if (!filename.startsWith(prefix)) {
      continue;
    }
    const encodedId = filename.slice(prefix.length, -'.json'.length);
    if (!encodedId) {
      return null;
    }

    let id = encodedId;
    if (type === 'sender-key') {
      id = encodedId.replace(/--/g, '::');
    } else if (type === 'app-state-sync-key') {
      id = encodedId.replace(/__/g, '/');
    }

    return { kind: 'key', type, id };
  }

  return null;
}

/**
 * Storage de credenciais e chaves Signal do Baileys sobre Redis/Godis,
 * mantendo cache write-through em memoria (JSON serializado) para leitura
 * instantanea e protecao contra leitura defasada em followers Raft.
 */
export class RedisAuthStore {
  private readonly kv: AuthKeyValueBackend;
  private readonly prefix: string;
  private readonly replacer?: (key: string, value: unknown) => unknown;
  private readonly reviver?: (key: string, value: unknown) => unknown;
  private readonly cache = new Map<string, string | null>();
  private writeTail: Promise<void> = Promise.resolve();

  constructor(options: RedisAuthStoreOptions) {
    this.kv = options.kv;
    this.prefix = options.keyPrefix ?? 'cansei:';
    this.replacer = options.codec?.replacer;
    this.reviver = options.codec?.reviver;
  }

  credsKey(): string {
    return `${this.prefix}auth:creds`;
  }

  signalKey(type: string, id: string): string {
    return `${this.prefix}auth:k:${type}:${id}`;
  }

  private signalKeyPrefix(): string {
    return `${this.prefix}auth:k:`;
  }

  private serialize(value: unknown): string {
    return JSON.stringify(value, this.replacer as never);
  }

  private deserialize<T>(raw: string): T {
    return JSON.parse(raw, this.reviver as never) as T;
  }

  async loadCreds<T>(initCreds: () => T): Promise<T> {
    const key = this.credsKey();
    const raw = await this.kv.get(key);
    if (raw !== null) {
      this.cache.set(key, raw);
      return this.deserialize<T>(raw);
    }
    const fresh = initCreds();
    await this.saveCreds(fresh);
    return fresh;
  }

  async saveCreds(creds: unknown): Promise<void> {
    const key = this.credsKey();
    const serialized = this.serialize(creds);
    await this.enqueueWrite(async () => {
      await this.kv.set(key, serialized);
      this.cache.set(key, serialized);
    });
  }

  async getKeys(
    type: string,
    ids: string[],
    transform?: (type: string, value: unknown) => unknown,
  ): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {};
    await Promise.all(
      ids.map(async (id) => {
        const redisKey = this.signalKey(type, id);
        let raw: string | null;
        if (this.cache.has(redisKey)) {
          raw = this.cache.get(redisKey) ?? null;
        } else {
          raw = await this.kv.get(redisKey);
          this.cache.set(redisKey, raw);
        }

        if (raw === null) {
          return;
        }

        let value: unknown = this.deserialize(raw);
        if (value !== null && value !== undefined && transform) {
          value = transform(type, value);
        }
        if (value !== null && value !== undefined) {
          result[id] = value;
        }
      }),
    );
    return result;
  }

  async setKeys(data: Record<string, Record<string, unknown> | undefined>): Promise<void> {
    const writes: Array<{ redisKey: string; serialized: string }> = [];
    const deletions: string[] = [];

    for (const [type, entries] of Object.entries(data)) {
      if (!entries) {
        continue;
      }
      for (const [id, value] of Object.entries(entries)) {
        const redisKey = this.signalKey(type, id);
        if (value !== null && value !== undefined) {
          writes.push({ redisKey, serialized: this.serialize(value) });
        } else {
          deletions.push(redisKey);
        }
      }
    }

    await this.enqueueWrite(async () => {
      for (const w of writes) {
        await this.kv.set(w.redisKey, w.serialized);
        this.cache.set(w.redisKey, w.serialized);
      }
      for (const redisKey of deletions) {
        await this.kv.del(redisKey);
        this.cache.set(redisKey, null);
      }
    });
  }

  async clearKeys(): Promise<void> {
    await this.enqueueWrite(async () => {
      const existing = await this.kv.keys(`${this.signalKeyPrefix()}*`);
      for (const redisKey of existing) {
        await this.kv.del(redisKey);
      }
      for (const cachedKey of [...this.cache.keys()]) {
        if (cachedKey.startsWith(this.signalKeyPrefix())) {
          this.cache.delete(cachedKey);
        }
      }
    });
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeTail.then(task, task);
    this.writeTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
