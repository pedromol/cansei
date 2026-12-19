import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConfigError,
  buildConfig,
  isJidMonitored,
  normalizeIndividualJid,
  parseAllowedJids,
  parseExcludedJids,
} from '../src/config.js';

function env(values: Record<string, string>): NodeJS.ProcessEnv {
  return { ...values } as NodeJS.ProcessEnv;
}

void test('normalizeIndividualJid aceita numeros e JIDs individuais', () => {
  assert.equal(
    normalizeIndividualJid('5521999999999'),
    '5521999999999@s.whatsapp.net',
  );
  assert.equal(
    normalizeIndividualJid('+55 (21) 99999-9999'),
    '5521999999999@s.whatsapp.net',
  );
  assert.equal(
    normalizeIndividualJid('5521999999999@c.us'),
    '5521999999999@s.whatsapp.net',
  );
  assert.equal(
    normalizeIndividualJid('75724719411447@lid'),
    '75724719411447@lid',
  );
});

void test('normalizeIndividualJid rejeita grupos, broadcast, status e newsletter', () => {
  assert.equal(normalizeIndividualJid('123456789-987654@g.us'), null);
  assert.equal(normalizeIndividualJid('status@broadcast'), null);
  assert.equal(normalizeIndividualJid('123456789@broadcast'), null);
  assert.equal(normalizeIndividualJid('123456789@newsletter'), null);
  assert.equal(normalizeIndividualJid('abc'), null);
});

void test('parseAllowedJids normaliza, remove duplicatas e exige allowlist', () => {
  const jids = parseAllowedJids('5521999999999, 5521999999999@c.us,5521888888888');
  assert.deepEqual([...jids].sort(), [
    '5521888888888@s.whatsapp.net',
    '5521999999999@s.whatsapp.net',
  ]);

  assert.throws(() => parseAllowedJids(''), ConfigError);
  assert.throws(() => parseAllowedJids('   '), ConfigError);
  assert.throws(() => parseAllowedJids('123456789-1@g.us'), ConfigError);
});

void test('buildConfig aplica defaults seguros', () => {
  const config = buildConfig(env({ ALLOWED_JIDS: '5521999999999' }));
  assert.equal(config.botName, 'Cansei');
  assert.equal(config.ephemeralSeconds, 604_800);
  assert.equal(config.cooldownMs, 24 * 60 * 60 * 1000);
  assert.equal(config.minDelayMs, 2 * 60 * 1000);
  assert.equal(config.maxDelayMs, 8 * 60 * 1000);
  assert.equal(config.openaiModel, 'gpt-4o-mini');
  assert.equal(config.openaiBaseUrl, 'https://api.openai.com/v1');
  assert.equal(config.openaiTimeoutMs, 8_000);
  assert.equal(config.openaiMaxRetries, 0);
  assert.equal(config.openaiTemperature, 1.05);
  assert.equal(config.openaiMaxTokens, 60);
  assert.equal(config.openaiApiKey, undefined);
});

void test('buildConfig valida EPHEMERAL_SECONDS', () => {
  for (const value of ['86400', '604800', '7776000']) {
    const config = buildConfig(
      env({ ALLOWED_JIDS: '5521999999999', EPHEMERAL_SECONDS: value }),
    );
    assert.equal(config.ephemeralSeconds, Number(value));
  }

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', EPHEMERAL_SECONDS: '3600' })),
    /EPHEMERAL_SECONDS deve ser 86400, 604800 ou 7776000/,
  );
});

void test('buildConfig valida e aceita parametros da OpenAI', () => {
  const config = buildConfig(
    env({
      ALLOWED_JIDS: '5521999999999',
      OPENAI_MODEL: 'modelo-customizado',
      OPENAI_BASE_URL: 'https://example.com/v1/',
      OPENAI_TIMEOUT_MS: '15000',
      OPENAI_MAX_RETRIES: '3',
      OPENAI_TEMPERATURE: '0.4',
      OPENAI_MAX_TOKENS: '120',
    }),
  );
  assert.equal(config.openaiModel, 'modelo-customizado');
  assert.equal(config.openaiBaseUrl, 'https://example.com/v1');
  assert.equal(config.openaiTimeoutMs, 15_000);
  assert.equal(config.openaiMaxRetries, 3);
  assert.equal(config.openaiTemperature, 0.4);
  assert.equal(config.openaiMaxTokens, 120);

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_BASE_URL: 'nao-e-url' })),
    /OPENAI_BASE_URL/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_BASE_URL: 'ftp://example.com' })),
    /OPENAI_BASE_URL/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_TIMEOUT_MS: '0' })),
    /OPENAI_TIMEOUT_MS/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_MAX_RETRIES: '11' })),
    /OPENAI_MAX_RETRIES/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_TEMPERATURE: '2.5' })),
    /OPENAI_TEMPERATURE/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', OPENAI_MAX_TOKENS: '0' })),
    /OPENAI_MAX_TOKENS/,
  );
});

void test('buildConfig valida delays e log level', () => {
  assert.throws(
    () =>
      buildConfig(
        env({
          ALLOWED_JIDS: '5521999999999',
          MIN_DELAY_MINUTES: '10',
          MAX_DELAY_MINUTES: '5',
        }),
      ),
    /MIN_DELAY_MINUTES/,
  );
  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '5521999999999', LOG_LEVEL: 'barulhento' })),
    /LOG_LEVEL/,
  );
});

void test('parseAllowedJids aceita wildcard "*" para monitorar todos', () => {
  const wildcard = parseAllowedJids('*');
  assert.equal(wildcard.has('*'), true);
});

void test('buildConfig aceita ALLOWED_JIDS="*" e EXCLUDED_JIDS', () => {
  const config = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      EXCLUDED_JIDS: '5521999999999, 5521888888888',
    }),
  );
  assert.equal(config.allowAll, true);
  assert.equal(config.excludedJids.has('5521999999999@s.whatsapp.net'), true);
  assert.equal(config.excludedJids.has('5521888888888@s.whatsapp.net'), true);
});

void test('buildConfig assume allowAll quando apenas EXCLUDED_JIDS e fornecido', () => {
  const config = buildConfig(
    env({
      EXCLUDED_JIDS: '5521999999999',
    }),
  );
  assert.equal(config.allowAll, true);
  assert.equal(config.excludedJids.has('5521999999999@s.whatsapp.net'), true);
});

void test('isJidMonitored respeita allowAll e lista de exclusao', () => {
  const excluded = new Set(['5521999999999@s.whatsapp.net']);
  const allowed = new Set(['5521888888888@s.whatsapp.net']);

  // Modo allowAll com exclusão
  assert.equal(
    isJidMonitored('5521999999999@s.whatsapp.net', {
      allowAll: true,
      allowedJids: new Set(['*']),
      excludedJids: excluded,
    }),
    false,
  );
  assert.equal(
    isJidMonitored('5521777777777@s.whatsapp.net', {
      allowAll: true,
      allowedJids: new Set(['*']),
      excludedJids: excluded,
    }),
    true,
  );

  // Modo restrito (allowlist)
  assert.equal(
    isJidMonitored('5521888888888@s.whatsapp.net', {
      allowAll: false,
      allowedJids: allowed,
      excludedJids: new Set(),
    }),
    true,
  );
  assert.equal(
    isJidMonitored('5521777777777@s.whatsapp.net', {
      allowAll: false,
      allowedJids: allowed,
      excludedJids: new Set(),
    }),
    false,
  );

  // Mapeamento LID -> Telefone via resolveJid
  const resolver = (jid: string) => {
    if (jid === '123456789@lid') return '5521999999999@s.whatsapp.net';
    if (jid === '987654321@lid') return '5521888888888@s.whatsapp.net';
    return undefined;
  };

  // LID cujo telefone esta na lista de exclusao: deve ser excluido!
  assert.equal(
    isJidMonitored(
      '123456789@lid',
      {
        allowAll: true,
        allowedJids: new Set(['*']),
        excludedJids: excluded,
      },
      resolver,
    ),
    false,
  );

  // LID cujo telefone esta na allowlist: deve ser permitido!
  assert.equal(
    isJidMonitored(
      '987654321@lid',
      {
        allowAll: false,
        allowedJids: allowed,
        excludedJids: new Set(),
      },
      resolver,
    ),
    true,
  );
});

void test('buildConfig aplica defaults e valida parametros do anti-delete', () => {
  const defaults = buildConfig(env({ ALLOWED_JIDS: '5521999999999' }));
  assert.equal(defaults.antiDeleteEnabled, true);
  assert.equal(defaults.antiDeleteAllowAll, true);
  assert.deepEqual([...defaults.antiDeleteAllowedJids], ['*']);
  assert.equal(defaults.antiDeleteExcludedJids.size, 0);
  assert.equal(defaults.antiDeleteTtlMs, 48 * 60 * 60 * 1000);
  assert.equal(defaults.antiDeleteMaxCacheBytes, 64 * 1024 * 1024);
  assert.equal(defaults.antiDeleteMaxMediaBytes, 15 * 1024 * 1024);
  assert.equal(defaults.antiDeleteMaxMessages, 2_000);

  const custom = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      ANTI_DELETE_ENABLED: 'false',
      ANTI_DELETE_ALLOWED_JIDS: '5521999999999',
      ANTI_DELETE_EXCLUDED_JIDS: '5521888888888',
      ANTI_DELETE_TTL_HOURS: '24',
      ANTI_DELETE_MAX_CACHE_MB: '128',
      ANTI_DELETE_MAX_MEDIA_MB: '20',
      ANTI_DELETE_MAX_MESSAGES: '500',
    }),
  );
  assert.equal(custom.antiDeleteEnabled, false);
  assert.equal(custom.antiDeleteAllowAll, false);
  assert.deepEqual([...custom.antiDeleteAllowedJids], ['5521999999999@s.whatsapp.net']);
  assert.deepEqual([...custom.antiDeleteExcludedJids], ['5521888888888@s.whatsapp.net']);
  assert.equal(custom.antiDeleteTtlMs, 24 * 60 * 60 * 1000);
  assert.equal(custom.antiDeleteMaxCacheBytes, 128 * 1024 * 1024);
  assert.equal(custom.antiDeleteMaxMediaBytes, 20 * 1024 * 1024);
  assert.equal(custom.antiDeleteMaxMessages, 500);

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '*', ANTI_DELETE_ENABLED: 'talvez' })),
    /ANTI_DELETE_ENABLED deve ser um booleano/,
  );

  assert.throws(
    () =>
      buildConfig(
        env({
          ALLOWED_JIDS: '*',
          ANTI_DELETE_MAX_CACHE_MB: '10',
          ANTI_DELETE_MAX_MEDIA_MB: '20',
        }),
      ),
    /ANTI_DELETE_MAX_MEDIA_MB .* nao pode ser maior que ANTI_DELETE_MAX_CACHE_MB/,
  );
});

void test('buildConfig valida REDIS_URL, REDIS_KEY_PREFIX e REDIS_TIMEOUT_MS', () => {
  const defaults = buildConfig(env({ ALLOWED_JIDS: '*' }));
  assert.equal(defaults.redisUrl, undefined);
  assert.equal(defaults.redisKeyPrefix, 'cansei:antidelete:');
  assert.equal(defaults.redisTimeoutMs, 2_000);

  const custom = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      REDIS_URL: 'redis://godis.godis.svc:6379',
      REDIS_KEY_PREFIX: 'custom:',
      REDIS_TIMEOUT_MS: '1500',
    }),
  );
  assert.equal(custom.redisUrl, 'redis://godis.godis.svc:6379');
  assert.equal(custom.redisKeyPrefix, 'custom:');
  assert.equal(custom.redisTimeoutMs, 1_500);

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '*', REDIS_URL: 'http://godis:6379' })),
    /REDIS_URL deve usar redis:\/\/ ou rediss:\/\//,
  );
});

void test('buildConfig valida variaveis do Whisper (contatos e grupos)', () => {
  const defaults = buildConfig(env({ ALLOWED_JIDS: '*' }));
  assert.equal(defaults.whisperEnabled, false);
  assert.equal(defaults.whisperBaseUrl, 'http://whisper.whisper.svc:8000');
  assert.equal(defaults.whisperModel, 'deepdml/faster-whisper-large-v3-turbo-ct2');
  assert.equal(defaults.whisperLanguage, 'pt');
  assert.equal(defaults.whisperTimeoutMs, 180_000);
  assert.equal(defaults.whisperMaxAudioBytes, 25 * 1024 * 1024);
  assert.equal(defaults.whisperMaxQueueSize, 50);
  assert.equal(defaults.whisperAllowAll, true);

  const custom = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      WHISPER_ENABLED: 'true',
      WHISPER_BASE_URL: 'http://whisper.local:8000/',
      WHISPER_MODEL: 'Systran/faster-whisper-large-v3',
      WHISPER_LANGUAGE: 'auto',
      WHISPER_TIMEOUT_MS: '120000',
      WHISPER_MAX_AUDIO_MB: '10',
      WHISPER_MAX_QUEUE_SIZE: '20',
      WHISPER_ALLOWED_JIDS: '5521999999999,120363111111111@g.us',
      WHISPER_EXCLUDED_JIDS: '120363999999999@g.us',
    }),
  );
  assert.equal(custom.whisperEnabled, true);
  assert.equal(custom.whisperBaseUrl, 'http://whisper.local:8000');
  assert.equal(custom.whisperModel, 'Systran/faster-whisper-large-v3');
  assert.equal(custom.whisperLanguage, undefined);
  assert.equal(custom.whisperTimeoutMs, 120_000);
  assert.equal(custom.whisperMaxAudioBytes, 10 * 1024 * 1024);
  assert.equal(custom.whisperMaxQueueSize, 20);
  assert.equal(custom.whisperAllowAll, false);
  assert.equal(custom.whisperAllowedJids.has('5521999999999@s.whatsapp.net'), true);
  assert.equal(custom.whisperAllowedJids.has('120363111111111@g.us'), true);
  assert.equal(custom.whisperExcludedJids.has('120363999999999@g.us'), true);

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '*', WHISPER_ALLOWED_JIDS: 'status@broadcast' })),
    /WHISPER_ALLOWED_JIDS contem uma entrada invalida/,
  );

  // Novas opcoes: anti-edit, viewOnce, gatilhos, progresso e resumo
  assert.equal(defaults.antiEditEnabled, true);
  assert.equal(defaults.viewOnceAutoReplyEnabled, true);
  assert.deepEqual([...defaults.whisperTriggerEmojis], ['👂', '📝']);
  assert.equal(defaults.whisperProgressReaction, '⏳');
  assert.equal(defaults.whisperSummaryMinSeconds, 60);
  assert.equal(defaults.whisperSummaryMinChars, 450);

  const customExtras = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      ANTI_EDIT_ENABLED: 'false',
      VIEW_ONCE_AUTO_REPLY_ENABLED: 'false',
      WHISPER_TRIGGER_EMOJIS: '🎧, 🗣️',
      WHISPER_PROGRESS_REACTION: 'none',
      WHISPER_SUMMARY_MIN_SECONDS: '90',
      WHISPER_SUMMARY_MIN_CHARS: '600',
    }),
  );
  assert.equal(customExtras.antiEditEnabled, false);
  assert.equal(customExtras.viewOnceAutoReplyEnabled, false);
  assert.deepEqual([...customExtras.whisperTriggerEmojis], ['🎧', '🗣️']);
  assert.equal(customExtras.whisperProgressReaction, undefined);
  assert.equal(customExtras.whisperSummaryMinSeconds, 90);
  assert.equal(customExtras.whisperSummaryMinChars, 600);

  // Anti-ligacao e anti-nohello
  assert.equal(defaults.callRejectEnabled, true);
  assert.equal(defaults.callRejectCooldownMs, 60_000);
  assert.equal(defaults.noHelloEnabled, true);
  assert.equal(defaults.noHelloDelayMs, 45_000);
  assert.equal(defaults.noHelloIdleMs, 60 * 60 * 1_000);
  assert.equal(defaults.noHelloCooldownMs, 12 * 60 * 60 * 1_000);

  const customGuards = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      CALL_REJECT_ENABLED: 'true',
      CALL_REJECT_EXCLUDED_JIDS: '5521999999999',
      CALL_REJECT_COOLDOWN_SECONDS: '120',
      NO_HELLO_ENABLED: 'true',
      NO_HELLO_EXCLUDED_JIDS: '5521888888888',
      NO_HELLO_DELAY_SECONDS: '30',
      NO_HELLO_IDLE_MINUTES: '90',
      NO_HELLO_COOLDOWN_HOURS: '24',
    }),
  );
  assert.equal(customGuards.callRejectExcludedJids.has('5521999999999@s.whatsapp.net'), true);
  assert.equal(customGuards.callRejectCooldownMs, 120_000);
  assert.equal(customGuards.noHelloExcludedJids.has('5521888888888@s.whatsapp.net'), true);
  assert.equal(customGuards.noHelloDelayMs, 30_000);
  assert.equal(customGuards.noHelloIdleMs, 90 * 60 * 1_000);
  assert.equal(customGuards.noHelloCooldownMs, 24 * 60 * 60 * 1_000);
});

void test('buildConfig valida STORAGE_BACKEND e REDIS_STATE_PREFIX', () => {
  const defaults = buildConfig(env({ ALLOWED_JIDS: '*' }));
  assert.equal(defaults.storageBackend, 'file');
  assert.equal(defaults.redisStatePrefix, 'cansei:');

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '*', STORAGE_BACKEND: 'redis' })),
    /STORAGE_BACKEND=redis exige REDIS_URL/,
  );

  assert.throws(
    () => buildConfig(env({ ALLOWED_JIDS: '*', STORAGE_BACKEND: 'postgres' })),
    /STORAGE_BACKEND invalido/,
  );

  const redisMode = buildConfig(
    env({
      ALLOWED_JIDS: '*',
      STORAGE_BACKEND: 'redis',
      REDIS_URL: 'redis://godis.godis.svc:6379',
      REDIS_STATE_PREFIX: 'custom:',
    }),
  );
  assert.equal(redisMode.storageBackend, 'redis');
  assert.equal(redisMode.redisStatePrefix, 'custom:');
});
