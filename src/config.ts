import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { config as loadEnv } from 'dotenv';

export const EPHEMERAL_CHOICES = [86_400, 604_800, 7_776_000] as const;
export type EphemeralSeconds = (typeof EPHEMERAL_CHOICES)[number];
export type StorageBackend = 'file' | 'redis';

const LOG_LEVELS = new Set([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);

const DEFAULT_BOT_NAME = 'Cansei';
const DEFAULT_EPHEMERAL_SECONDS: EphemeralSeconds = 604_800;
const DEFAULT_COOLDOWN_HOURS = 24;
const DEFAULT_MIN_DELAY_MINUTES = 2;
const DEFAULT_MAX_DELAY_MINUTES = 8;
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_TIMEOUT_MS = 8_000;
const DEFAULT_OPENAI_MAX_RETRIES = 0;
const DEFAULT_OPENAI_TEMPERATURE = 1.05;
const DEFAULT_OPENAI_MAX_TOKENS = 60;
const DEFAULT_ANTI_DELETE_ENABLED = true;
const DEFAULT_ANTI_DELETE_TTL_HOURS = 48;
const DEFAULT_ANTI_DELETE_MAX_CACHE_MB = 64;
const DEFAULT_ANTI_DELETE_MAX_MEDIA_MB = 15;
const DEFAULT_ANTI_DELETE_MAX_MESSAGES = 2_000;
const DEFAULT_REDIS_KEY_PREFIX = 'cansei:antidelete:';
const DEFAULT_REDIS_STATE_PREFIX = 'cansei:';
const DEFAULT_STORAGE_BACKEND: StorageBackend = 'file';
const DEFAULT_REDIS_TIMEOUT_MS = 2_000;
const DEFAULT_WHISPER_ENABLED = false;
const DEFAULT_WHISPER_BASE_URL = 'http://whisper.whisper.svc:8000';
const DEFAULT_WHISPER_MODEL = 'deepdml/faster-whisper-large-v3-turbo-ct2';
const DEFAULT_WHISPER_LANGUAGE = 'pt';
const DEFAULT_WHISPER_TIMEOUT_MS = 180_000;
const DEFAULT_WHISPER_MAX_AUDIO_MB = 25;
const DEFAULT_WHISPER_MAX_QUEUE_SIZE = 50;
const DEFAULT_WHISPER_TRIGGER_EMOJIS = '👂,📝';
const DEFAULT_WHISPER_PROGRESS_REACTION = '⏳';
const DEFAULT_WHISPER_SUMMARY_MIN_SECONDS = 60;
const DEFAULT_WHISPER_SUMMARY_MIN_CHARS = 450;
const DEFAULT_ANTI_EDIT_ENABLED = true;
const DEFAULT_VIEW_ONCE_AUTO_REPLY_ENABLED = true;
const DEFAULT_CALL_REJECT_ENABLED = true;
const DEFAULT_CALL_REJECT_COOLDOWN_SECONDS = 60;
const DEFAULT_NO_HELLO_ENABLED = true;
const DEFAULT_NO_HELLO_DELAY_SECONDS = 45;
const DEFAULT_NO_HELLO_IDLE_MINUTES = 60;
const DEFAULT_NO_HELLO_COOLDOWN_HOURS = 12;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface AppConfig {
  botName: string;
  allowedJids: ReadonlySet<string>;
  excludedJids: ReadonlySet<string>;
  allowAll: boolean;
  ephemeralSeconds: EphemeralSeconds;
  cooldownMs: number;
  minDelayMs: number;
  maxDelayMs: number;
  openaiApiKey?: string;
  openaiModel: string;
  openaiBaseUrl: string;
  openaiTimeoutMs: number;
  openaiMaxRetries: number;
  openaiTemperature: number;
  openaiMaxTokens: number;
  telegramBotToken?: string;
  telegramChatId?: string;
  antiDeleteEnabled: boolean;
  antiEditEnabled: boolean;
  viewOnceAutoReplyEnabled: boolean;
  callRejectEnabled: boolean;
  callRejectExcludedJids: ReadonlySet<string>;
  callRejectCooldownMs: number;
  noHelloEnabled: boolean;
  noHelloAllowedJids: ReadonlySet<string>;
  noHelloExcludedJids: ReadonlySet<string>;
  noHelloAllowAll: boolean;
  noHelloDelayMs: number;
  noHelloIdleMs: number;
  noHelloCooldownMs: number;
  antiDeleteAllowedJids: ReadonlySet<string>;
  antiDeleteExcludedJids: ReadonlySet<string>;
  antiDeleteAllowAll: boolean;
  antiDeleteTtlMs: number;
  antiDeleteMaxCacheBytes: number;
  antiDeleteMaxMediaBytes: number;
  antiDeleteMaxMessages: number;
  redisUrl?: string;
  redisKeyPrefix: string;
  redisStatePrefix: string;
  storageBackend: StorageBackend;
  redisTimeoutMs: number;
  whisperEnabled: boolean;
  whisperBaseUrl: string;
  whisperModel: string;
  whisperLanguage?: string;
  whisperApiKey?: string;
  whisperTimeoutMs: number;
  whisperMaxAudioBytes: number;
  whisperMaxQueueSize: number;
  whisperTriggerEmojis: ReadonlySet<string>;
  whisperProgressReaction?: string;
  whisperSummaryMinSeconds: number;
  whisperSummaryMinChars: number;
  whisperAllowedJids: ReadonlySet<string>;
  whisperExcludedJids: ReadonlySet<string>;
  whisperAllowAll: boolean;
  logLevel: string;
  authDir: string;
  dataDir: string;
  statePath: string;
  auditPath: string;
}

/**
 * Normaliza um numero internacional ou um JID individual para o formato
 * "<numero>@s.whatsapp.net". Retorna null para grupos, broadcasts, status,
 * newsletters, LIDs e qualquer valor invalido.
 */
export function normalizeIndividualJid(input: string): string | null {
  if (typeof input !== 'string') {
    return null;
  }

  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  const atIndex = trimmed.indexOf('@');
  let localPart = trimmed;
  let server = 's.whatsapp.net';

  if (atIndex !== -1) {
    if (trimmed.indexOf('@', atIndex + 1) !== -1) {
      return null;
    }
    localPart = trimmed.slice(0, atIndex);
    server = trimmed.slice(atIndex + 1);
    if (server === 'c.us') {
      server = 's.whatsapp.net';
    }
  }

  const colonIndex = localPart.indexOf(':');
  if (colonIndex !== -1) {
    localPart = localPart.slice(0, colonIndex);
  }

  const digits = localPart.replace(/[\s()+\-.]/g, '');

  if (server === 'lid') {
    if (!/^\d{8,25}$/.test(digits)) {
      return null;
    }
    return `${digits}@lid`;
  }

  if (server !== 's.whatsapp.net') {
    return null;
  }

  if (!/^\d{8,15}$/.test(digits)) {
    return null;
  }

  return `${digits}@s.whatsapp.net`;
}

/**
 * Normaliza um JID individual ou de grupo ("<id>@g.us").
 * Rejeita broadcasts, status, newsletters e entradas invalidas.
 */
export function normalizeChatJid(input: string): string | null {
  if (typeof input !== 'string') {
    return null;
  }

  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  if (trimmed.endsWith('@g.us')) {
    const localPart = trimmed.slice(0, -'@g.us'.length);
    if (!/^[0-9-]+$/.test(localPart) || localPart.length < 5) {
      return null;
    }
    return `${localPart}@g.us`;
  }

  return normalizeIndividualJid(trimmed);
}

export function parseChatJidList(raw: string | undefined, varName = 'JIDS'): ReadonlySet<string> {
  if (!raw || !raw.trim()) {
    return new Set<string>();
  }

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const jids = new Set<string>();
  for (const entry of entries) {
    const jid = normalizeChatJid(entry);
    if (!jid) {
      throw new ConfigError(
        `${varName} contem uma entrada invalida: "${entry}". Use contatos individuais ou grupos (@g.us).`,
      );
    }
    jids.add(jid);
  }

  return jids;
}

export function parseAllowedChatJids(
  raw: string | undefined,
  varName = 'WHISPER_ALLOWED_JIDS',
  hasExcluded = false,
): ReadonlySet<string> {
  const trimmed = raw?.trim();

  if (trimmed === '*') {
    return new Set(['*']);
  }

  if (!trimmed) {
    if (hasExcluded) {
      return new Set(['*']);
    }
    return new Set(['*']);
  }

  const entries = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const jids = new Set<string>();
  for (const entry of entries) {
    if (entry === '*') {
      jids.add('*');
      continue;
    }
    const jid = normalizeChatJid(entry);
    if (!jid) {
      throw new ConfigError(
        `${varName} contem uma entrada invalida: "${entry}". Use contatos individuais, grupos (@g.us) ou "*".`,
      );
    }
    jids.add(jid);
  }

  return jids;
}

export function parseJidList(raw: string | undefined, varName = 'JIDS'): ReadonlySet<string> {
  if (!raw || !raw.trim()) {
    return new Set<string>();
  }

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const jids = new Set<string>();
  for (const entry of entries) {
    const jid = normalizeIndividualJid(entry);
    if (!jid) {
      throw new ConfigError(
        `${varName} contem uma entrada invalida: "${entry}". Use apenas contatos individuais no formato internacional, sem "+".`,
      );
    }
    jids.add(jid);
  }

  return jids;
}

export function parseAllowedJids(
  raw: string | undefined,
  hasExcluded = false,
): ReadonlySet<string> {
  const trimmed = raw?.trim();

  if (trimmed === '*') {
    return new Set(['*']);
  }

  if (!trimmed) {
    if (hasExcluded) {
      return new Set(['*']);
    }
    throw new ConfigError(
      'ALLOWED_JIDS esta vazio. Informe ao menos um numero internacional, "*" para todos, ou configure EXCLUDED_JIDS.',
    );
  }

  const entries = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    if (hasExcluded) {
      return new Set(['*']);
    }
    throw new ConfigError(
      'ALLOWED_JIDS esta vazio. Informe ao menos um numero internacional, "*" para todos, ou configure EXCLUDED_JIDS.',
    );
  }

  const jids = new Set<string>();
  for (const entry of entries) {
    if (entry === '*') {
      jids.add('*');
      continue;
    }
    const jid = normalizeIndividualJid(entry);
    if (!jid) {
      throw new ConfigError(
        `ALLOWED_JIDS contem uma entrada invalida: "${entry}". Use apenas contatos individuais no formato internacional, sem "+".`,
      );
    }
    jids.add(jid);
  }

  return jids;
}

export function parseExcludedJids(raw: string | undefined): ReadonlySet<string> {
  return parseJidList(raw, 'EXCLUDED_JIDS');
}

export function isJidMonitored(
  jid: string,
  config: Pick<AppConfig, 'allowedJids' | 'excludedJids' | 'allowAll'>,
  resolveJid?: (jid: string) => string | undefined,
): boolean {
  const alternateJid = resolveJid ? resolveJid(jid) : undefined;

  if (
    config.excludedJids.has(jid) ||
    (alternateJid !== undefined && config.excludedJids.has(alternateJid))
  ) {
    return false;
  }
  if (config.allowAll || config.allowedJids.has('*')) {
    return true;
  }
  return (
    config.allowedJids.has(jid) ||
    (alternateJid !== undefined && config.allowedJids.has(alternateJid))
  );
}

function readString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readBoolean(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = readString(env, key);
  if (raw === undefined) {
    return fallback;
  }

  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'sim') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'nao') {
    return false;
  }

  throw new ConfigError(
    `${key} deve ser um booleano (true/false). Valor recebido: "${raw}".`,
  );
}

function readUrl(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = readString(env, key);
  if (raw === undefined) {
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${key} deve ser uma URL valida. Valor recebido: "${raw}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${key} deve usar http ou https. Valor recebido: "${raw}".`);
  }

  return parsed.toString().replace(/\/+$/, '');
}

function readRedisUrl(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = readString(env, key);
  if (raw === undefined) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${key} deve ser uma URL valida. Valor recebido: "${raw}".`);
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new ConfigError(`${key} deve usar redis:// ou rediss://. Valor recebido: "${raw}".`);
  }

  if (!parsed.hostname) {
    throw new ConfigError(`${key} deve informar o host do Redis/Godis.`);
  }

  return raw;
}

function readNumber(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  options: { min: number; max: number },
): number {
  const raw = readString(env, key);
  if (raw === undefined) {
    return fallback;
  }

  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) {
    throw new ConfigError(`${key} deve ser um numero. Valor recebido: "${raw}".`);
  }

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${key} deve ser um numero finito.`);
  }
  if (value < options.min || value > options.max) {
    throw new ConfigError(
      `${key} deve estar entre ${options.min} e ${options.max}. Valor recebido: ${value}.`,
    );
  }

  return value;
}

function readInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  options: { min: number; max: number },
): number {
  const raw = readString(env, key);
  if (raw === undefined) {
    return fallback;
  }

  if (!/^-?\d+$/.test(raw)) {
    throw new ConfigError(`${key} deve ser um numero inteiro. Valor recebido: "${raw}".`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ConfigError(`${key} deve ser um numero inteiro seguro.`);
  }
  if (value < options.min || value > options.max) {
    throw new ConfigError(
      `${key} deve estar entre ${options.min} e ${options.max}. Valor recebido: ${value}.`,
    );
  }

  return value;
}

export function buildConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const botName = readString(env, 'BOT_NAME') ?? DEFAULT_BOT_NAME;
  const excludedJids = parseExcludedJids(env.EXCLUDED_JIDS);
  const allowedJids = parseAllowedJids(env.ALLOWED_JIDS, excludedJids.size > 0);
  const allowAll = allowedJids.has('*');

  const ephemeralRaw = readInteger(
    env,
    'EPHEMERAL_SECONDS',
    DEFAULT_EPHEMERAL_SECONDS,
    { min: 0, max: 10_000_000 },
  );
  if (!(EPHEMERAL_CHOICES as readonly number[]).includes(ephemeralRaw)) {
    throw new ConfigError(
      `EPHEMERAL_SECONDS deve ser 86400, 604800 ou 7776000. Valor recebido: ${ephemeralRaw}.`,
    );
  }
  const ephemeralSeconds = ephemeralRaw as EphemeralSeconds;

  const cooldownHours = readInteger(env, 'COOLDOWN_HOURS', DEFAULT_COOLDOWN_HOURS, {
    min: 0,
    max: 24 * 365,
  });
  const minDelayMinutes = readInteger(env, 'MIN_DELAY_MINUTES', DEFAULT_MIN_DELAY_MINUTES, {
    min: 0,
    max: 525_600,
  });
  const maxDelayMinutes = readInteger(env, 'MAX_DELAY_MINUTES', DEFAULT_MAX_DELAY_MINUTES, {
    min: 0,
    max: 525_600,
  });

  if (minDelayMinutes > maxDelayMinutes) {
    throw new ConfigError(
      `MIN_DELAY_MINUTES (${minDelayMinutes}) nao pode ser maior que MAX_DELAY_MINUTES (${maxDelayMinutes}).`,
    );
  }

  const logLevel = readString(env, 'LOG_LEVEL') ?? 'info';
  if (!LOG_LEVELS.has(logLevel)) {
    throw new ConfigError(
      `LOG_LEVEL invalido: "${logLevel}". Use fatal, error, warn, info, debug, trace ou silent.`,
    );
  }

  const authDir = path.resolve(process.cwd(), readString(env, 'AUTH_DIR') ?? 'auth');
  const dataDir = path.resolve(process.cwd(), readString(env, 'DATA_DIR') ?? 'data');

  const openaiApiKey = readString(env, 'OPENAI_API_KEY');
  const openaiBaseUrl = readUrl(env, 'OPENAI_BASE_URL', DEFAULT_OPENAI_BASE_URL);
  const openaiTimeoutMs = readInteger(env, 'OPENAI_TIMEOUT_MS', DEFAULT_OPENAI_TIMEOUT_MS, {
    min: 100,
    max: 300_000,
  });
  const openaiMaxRetries = readInteger(env, 'OPENAI_MAX_RETRIES', DEFAULT_OPENAI_MAX_RETRIES, {
    min: 0,
    max: 10,
  });
  const openaiTemperature = readNumber(
    env,
    'OPENAI_TEMPERATURE',
    DEFAULT_OPENAI_TEMPERATURE,
    { min: 0, max: 2 },
  );
  const openaiMaxTokens = readInteger(env, 'OPENAI_MAX_TOKENS', DEFAULT_OPENAI_MAX_TOKENS, {
    min: 1,
    max: 4_096,
  });

  const telegramBotToken = readString(env, 'TELEGRAM_BOT_TOKEN') ?? readString(env, 'TELEGRAM_TOKEN');
  const telegramChatId = readString(env, 'TELEGRAM_CHAT_ID');

  const antiDeleteEnabled = readBoolean(env, 'ANTI_DELETE_ENABLED', DEFAULT_ANTI_DELETE_ENABLED);
  const antiEditEnabled = readBoolean(env, 'ANTI_EDIT_ENABLED', DEFAULT_ANTI_EDIT_ENABLED);
  const viewOnceAutoReplyEnabled = readBoolean(
    env,
    'VIEW_ONCE_AUTO_REPLY_ENABLED',
    DEFAULT_VIEW_ONCE_AUTO_REPLY_ENABLED,
  );
  const callRejectEnabled = readBoolean(
    env,
    'CALL_REJECT_ENABLED',
    DEFAULT_CALL_REJECT_ENABLED,
  );
  const callRejectExcludedJids = parseJidList(
    env.CALL_REJECT_EXCLUDED_JIDS,
    'CALL_REJECT_EXCLUDED_JIDS',
  );
  const callRejectCooldownSeconds = readInteger(
    env,
    'CALL_REJECT_COOLDOWN_SECONDS',
    DEFAULT_CALL_REJECT_COOLDOWN_SECONDS,
    { min: 0, max: 86_400 },
  );

  const noHelloEnabled = readBoolean(env, 'NO_HELLO_ENABLED', DEFAULT_NO_HELLO_ENABLED);
  const noHelloExcludedJids = parseJidList(
    env.NO_HELLO_EXCLUDED_JIDS,
    'NO_HELLO_EXCLUDED_JIDS',
  );
  const noHelloAllowedJids = parseAllowedJids(
    readString(env, 'NO_HELLO_ALLOWED_JIDS') ?? '*',
    noHelloExcludedJids.size > 0,
  );
  const noHelloAllowAll = noHelloAllowedJids.has('*');
  const noHelloDelaySeconds = readInteger(
    env,
    'NO_HELLO_DELAY_SECONDS',
    DEFAULT_NO_HELLO_DELAY_SECONDS,
    { min: 5, max: 600 },
  );
  const noHelloIdleMinutes = readInteger(
    env,
    'NO_HELLO_IDLE_MINUTES',
    DEFAULT_NO_HELLO_IDLE_MINUTES,
    { min: 0, max: 10_080 },
  );
  const noHelloCooldownHours = readInteger(
    env,
    'NO_HELLO_COOLDOWN_HOURS',
    DEFAULT_NO_HELLO_COOLDOWN_HOURS,
    { min: 0, max: 24 * 365 },
  );
  const antiDeleteExcludedJids = parseJidList(
    env.ANTI_DELETE_EXCLUDED_JIDS,
    'ANTI_DELETE_EXCLUDED_JIDS',
  );
  const antiDeleteAllowedJids = parseAllowedJids(
    readString(env, 'ANTI_DELETE_ALLOWED_JIDS') ?? '*',
    antiDeleteExcludedJids.size > 0,
  );
  const antiDeleteAllowAll = antiDeleteAllowedJids.has('*');
  const antiDeleteTtlHours = readInteger(
    env,
    'ANTI_DELETE_TTL_HOURS',
    DEFAULT_ANTI_DELETE_TTL_HOURS,
    { min: 1, max: 24 * 7 },
  );
  const antiDeleteMaxCacheMb = readInteger(
    env,
    'ANTI_DELETE_MAX_CACHE_MB',
    DEFAULT_ANTI_DELETE_MAX_CACHE_MB,
    { min: 1, max: 512 },
  );
  const antiDeleteMaxMediaMb = readInteger(
    env,
    'ANTI_DELETE_MAX_MEDIA_MB',
    DEFAULT_ANTI_DELETE_MAX_MEDIA_MB,
    { min: 1, max: 100 },
  );
  const antiDeleteMaxMessages = readInteger(
    env,
    'ANTI_DELETE_MAX_MESSAGES',
    DEFAULT_ANTI_DELETE_MAX_MESSAGES,
    { min: 10, max: 50_000 },
  );

  const redisUrl = readRedisUrl(env, 'REDIS_URL');
  const redisKeyPrefix = readString(env, 'REDIS_KEY_PREFIX') ?? DEFAULT_REDIS_KEY_PREFIX;
  const redisStatePrefix = readString(env, 'REDIS_STATE_PREFIX') ?? DEFAULT_REDIS_STATE_PREFIX;
  const storageBackendRaw = (readString(env, 'STORAGE_BACKEND') ?? DEFAULT_STORAGE_BACKEND).toLowerCase();
  if (storageBackendRaw !== 'file' && storageBackendRaw !== 'redis') {
    throw new ConfigError(
      `STORAGE_BACKEND invalido: "${storageBackendRaw}". Use "file" ou "redis".`,
    );
  }
  const storageBackend: StorageBackend = storageBackendRaw;
  if (storageBackend === 'redis' && !redisUrl) {
    throw new ConfigError('STORAGE_BACKEND=redis exige REDIS_URL configurada.');
  }
  const redisTimeoutMs = readInteger(env, 'REDIS_TIMEOUT_MS', DEFAULT_REDIS_TIMEOUT_MS, {
    min: 100,
    max: 30_000,
  });

  const whisperEnabled = readBoolean(env, 'WHISPER_ENABLED', DEFAULT_WHISPER_ENABLED);
  const whisperBaseUrl = readUrl(env, 'WHISPER_BASE_URL', DEFAULT_WHISPER_BASE_URL);
  const whisperModel = readString(env, 'WHISPER_MODEL') ?? DEFAULT_WHISPER_MODEL;
  const whisperLanguageRaw = readString(env, 'WHISPER_LANGUAGE');
  const whisperLanguage =
    whisperLanguageRaw === undefined
      ? DEFAULT_WHISPER_LANGUAGE
      : whisperLanguageRaw.toLowerCase() === 'auto'
        ? undefined
        : whisperLanguageRaw;
  const whisperApiKey = readString(env, 'WHISPER_API_KEY');
  const whisperTimeoutMs = readInteger(env, 'WHISPER_TIMEOUT_MS', DEFAULT_WHISPER_TIMEOUT_MS, {
    min: 1_000,
    max: 1_800_000,
  });
  const whisperMaxAudioMb = readInteger(
    env,
    'WHISPER_MAX_AUDIO_MB',
    DEFAULT_WHISPER_MAX_AUDIO_MB,
    { min: 1, max: 100 },
  );
  const whisperMaxQueueSize = readInteger(
    env,
    'WHISPER_MAX_QUEUE_SIZE',
    DEFAULT_WHISPER_MAX_QUEUE_SIZE,
    { min: 1, max: 1_000 },
  );
  const whisperTriggerRaw =
    env.WHISPER_TRIGGER_EMOJIS !== undefined
      ? env.WHISPER_TRIGGER_EMOJIS
      : DEFAULT_WHISPER_TRIGGER_EMOJIS;
  const whisperTriggerEmojis = new Set(
    whisperTriggerRaw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry.toLowerCase() !== 'none'),
  );
  const whisperProgressRaw =
    env.WHISPER_PROGRESS_REACTION !== undefined
      ? env.WHISPER_PROGRESS_REACTION.trim()
      : DEFAULT_WHISPER_PROGRESS_REACTION;
  const whisperProgressReaction =
    whisperProgressRaw.length > 0 && whisperProgressRaw.toLowerCase() !== 'none'
      ? whisperProgressRaw
      : undefined;
  const whisperSummaryMinSeconds = readInteger(
    env,
    'WHISPER_SUMMARY_MIN_SECONDS',
    DEFAULT_WHISPER_SUMMARY_MIN_SECONDS,
    { min: 0, max: 3_600 },
  );
  const whisperSummaryMinChars = readInteger(
    env,
    'WHISPER_SUMMARY_MIN_CHARS',
    DEFAULT_WHISPER_SUMMARY_MIN_CHARS,
    { min: 0, max: 50_000 },
  );
  const whisperExcludedJids = parseChatJidList(
    env.WHISPER_EXCLUDED_JIDS,
    'WHISPER_EXCLUDED_JIDS',
  );
  const whisperAllowedJids = parseAllowedChatJids(
    readString(env, 'WHISPER_ALLOWED_JIDS') ?? '*',
    'WHISPER_ALLOWED_JIDS',
    whisperExcludedJids.size > 0,
  );
  const whisperAllowAll = whisperAllowedJids.has('*');

  if (antiDeleteMaxMediaMb > antiDeleteMaxCacheMb) {
    throw new ConfigError(
      `ANTI_DELETE_MAX_MEDIA_MB (${antiDeleteMaxMediaMb}) nao pode ser maior que ANTI_DELETE_MAX_CACHE_MB (${antiDeleteMaxCacheMb}).`,
    );
  }

  return {
    botName,
    allowedJids,
    excludedJids,
    allowAll,
    ephemeralSeconds,
    cooldownMs: cooldownHours * 60 * 60 * 1000,
    minDelayMs: minDelayMinutes * 60 * 1000,
    maxDelayMs: maxDelayMinutes * 60 * 1000,
    ...(openaiApiKey ? { openaiApiKey } : {}),
    openaiModel: readString(env, 'OPENAI_MODEL') ?? DEFAULT_OPENAI_MODEL,
    openaiBaseUrl,
    openaiTimeoutMs,
    openaiMaxRetries,
    openaiTemperature,
    openaiMaxTokens,
    ...(telegramBotToken ? { telegramBotToken } : {}),
    ...(telegramChatId ? { telegramChatId } : {}),
    antiDeleteEnabled,
    antiEditEnabled,
    viewOnceAutoReplyEnabled,
    callRejectEnabled,
    callRejectExcludedJids,
    callRejectCooldownMs: callRejectCooldownSeconds * 1_000,
    noHelloEnabled,
    noHelloAllowedJids,
    noHelloExcludedJids,
    noHelloAllowAll,
    noHelloDelayMs: noHelloDelaySeconds * 1_000,
    noHelloIdleMs: noHelloIdleMinutes * 60 * 1_000,
    noHelloCooldownMs: noHelloCooldownHours * 60 * 60 * 1_000,
    antiDeleteAllowedJids,
    antiDeleteExcludedJids,
    antiDeleteAllowAll,
    antiDeleteTtlMs: antiDeleteTtlHours * 60 * 60 * 1000,
    antiDeleteMaxCacheBytes: antiDeleteMaxCacheMb * 1024 * 1024,
    antiDeleteMaxMediaBytes: antiDeleteMaxMediaMb * 1024 * 1024,
    antiDeleteMaxMessages,
    ...(redisUrl ? { redisUrl } : {}),
    redisKeyPrefix,
    redisStatePrefix,
    storageBackend,
    redisTimeoutMs,
    whisperEnabled,
    whisperBaseUrl,
    whisperModel,
    ...(whisperLanguage ? { whisperLanguage } : {}),
    ...(whisperApiKey ? { whisperApiKey } : {}),
    whisperTimeoutMs,
    whisperMaxAudioBytes: whisperMaxAudioMb * 1024 * 1024,
    whisperMaxQueueSize,
    whisperTriggerEmojis,
    ...(whisperProgressReaction ? { whisperProgressReaction } : {}),
    whisperSummaryMinSeconds,
    whisperSummaryMinChars,
    whisperAllowedJids,
    whisperExcludedJids,
    whisperAllowAll,
    logLevel,
    authDir,
    dataDir,
    statePath: path.join(dataDir, 'state.json'),
    auditPath: path.join(dataDir, 'audit.jsonl'),
  };
}

export function ensureRuntimeDirs(
  config: Pick<AppConfig, 'authDir' | 'dataDir'> & { storageBackend?: StorageBackend },
): void {
  if (config.storageBackend === 'redis') {
    return;
  }
  mkdirSync(config.authDir, { recursive: true, mode: 0o700 });
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}

export function loadConfig(): AppConfig {
  loadEnv({ quiet: true });
  return buildConfig(process.env);
}
