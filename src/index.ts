import { randomInt } from 'node:crypto';
import makeWASocket, {
  areJidsSameUser,
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  getContentType,
  initAuthCreds,
  isJidBroadcast,
  isJidNewsletter,
  isJidStatusBroadcast,
  normalizeMessageContent,
  proto,
  useMultiFileAuthState,
  WAMessageStubType,
  type AuthenticationState,
  type BinaryNode,
  type Chat,
  type ConnectionState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type WACallEvent,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import {
  AntiDeleteGuard,
  type AntiDeleteActions,
  type CapturedContent,
} from './antidelete.js';
import { CallGuard } from './callguard.js';
import {
  ConfigError,
  ensureRuntimeDirs,
  loadConfig,
  normalizeIndividualJid,
  type AppConfig,
} from './config.js';
import { EphemeralGuard, type GuardActions } from './guard.js';
import { MessageGenerator } from './llm.js';
import { NoHelloGuard } from './nohello.js';
import { escapeHtml, formatPhoneFromJid, TelegramNotifier } from './notifier.js';
import { RedisAntiDeleteStore, RedisKeyValueStore } from './redis.js';
import { RedisAuthStore } from './redis-auth.js';
import {
  AuditLogger,
  createRedisAuditAdapter,
  createRedisStateAdapter,
  StateStore,
} from './state.js';
import {
  WhisperTranscriber,
  type WhisperActions,
} from './whisper.js';

function loadStartupConfig(): AppConfig {
  try {
    const loaded = loadConfig();
    ensureRuntimeDirs(loaded);
    return loaded;
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[cansei] Configuracao invalida: ${error.message}`);
      process.exit(1);
    }
    console.error(`[cansei] Falha ao preparar a aplicacao: ${describeError(error)}`);
    process.exit(1);
  }
}

const config = loadStartupConfig();

const logger = pino({
  level: config.logLevel,
  base: { app: 'cansei' },
});

const baileysLogger = pino({
  level: config.logLevel === 'trace' || config.logLevel === 'debug' ? config.logLevel : 'warn',
  base: { module: 'baileys' },
});

const primaryRedis =
  config.storageBackend === 'redis' && config.redisUrl
    ? new RedisKeyValueStore({
        url: config.redisUrl,
        timeoutMs: Math.max(config.redisTimeoutMs, 5_000),
        logger,
      })
    : undefined;

const state = primaryRedis
  ? StateStore.withAdapter(
      createRedisStateAdapter(primaryRedis, `${config.redisStatePrefix}state`),
      `redis:${config.redisStatePrefix}state`,
      logger,
    )
  : new StateStore(config.statePath, logger);

const audit = primaryRedis
  ? AuditLogger.withAdapter(
      createRedisAuditAdapter(primaryRedis, `${config.redisStatePrefix}audit`),
      logger,
    )
  : new AuditLogger(config.auditPath, logger);
const notifier = new TelegramNotifier({
  botToken: config.telegramBotToken,
  chatId: config.telegramChatId,
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
});
const messages = new MessageGenerator({
  model: config.openaiModel,
  botName: config.botName,
  baseUrl: config.openaiBaseUrl,
  timeoutMs: config.openaiTimeoutMs,
  maxRetries: config.openaiMaxRetries,
  temperature: config.openaiTemperature,
  maxTokens: config.openaiMaxTokens,
  logger,
  ...(config.openaiApiKey ? { apiKey: config.openaiApiKey } : {}),
});

let socket: WASocket | null = null;
let connected = false;
let connecting = false;
let shuttingDown = false;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;

interface OpenWaiter {
  resolve: (sock: WASocket) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const openWaiters = new Set<OpenWaiter>();

function flushOpenWaiters(): void {
  if (!socket || !connected) {
    return;
  }

  const current = socket;
  for (const waiter of [...openWaiters]) {
    clearTimeout(waiter.timer);
    openWaiters.delete(waiter);
    waiter.resolve(current);
  }
}

function rejectOpenWaiters(error: Error): void {
  for (const waiter of [...openWaiters]) {
    clearTimeout(waiter.timer);
    openWaiters.delete(waiter);
    waiter.reject(error);
  }
}

/**
 * Acões externas esperam a conexão ficar disponível, em vez de falhar
 * imediatamente durante uma reconexão transitória.
 */
function waitForSocket(timeoutMs = 120_000): Promise<WASocket> {
  if (socket && connected) {
    return Promise.resolve(socket);
  }

  return new Promise<WASocket>((resolve, reject) => {
    const waiter: OpenWaiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        openWaiters.delete(waiter);
        reject(new Error('WhatsApp nao reconectou dentro do tempo limite.'));
      }, timeoutMs),
    };
    openWaiters.add(waiter);
  });
}

const lidToPn = new Map<string, string>();
const pnToLid = new Map<string, string>();

function registerJidPair(jidA: unknown, jidB: unknown): void {
  if (typeof jidA !== 'string' || typeof jidB !== 'string' || !jidA || !jidB) {
    return;
  }
  const a = normalizeIndividualJid(jidA);
  const b = normalizeIndividualJid(jidB);
  if (!a || !b) {
    return;
  }
  if (a.endsWith('@lid') && b.endsWith('@s.whatsapp.net')) {
    lidToPn.set(a, b);
    pnToLid.set(b, a);
  } else if (b.endsWith('@lid') && a.endsWith('@s.whatsapp.net')) {
    lidToPn.set(b, a);
    pnToLid.set(a, b);
  }
}

function isSelfJid(jid: string | null | undefined, sock: WASocket | null = socket): boolean {
  if (!jid || !sock?.user) {
    return false;
  }
  const meId = sock.user.id;
  const meLid = (sock.user as { lid?: string } | undefined)?.lid;
  return Boolean(
    (meId && areJidsSameUser(jid, meId)) || (meLid && areJidsSameUser(jid, meLid)),
  );
}

const actions: GuardActions = {
  async setEphemeral(jid, seconds) {
    const sock = await waitForSocket();
    const alternateJid = jid.endsWith('@lid') ? lidToPn.get(jid) : pnToLid.get(jid);

    try {
      await sock.sendMessage(jid, { disappearingMessagesInChat: seconds });
    } catch (error) {
      if (alternateJid && alternateJid !== jid) {
        logger.warn(
          { jid, alternateJid, seconds, err: describeError(error) },
          'Falha ao configurar mensagens efemeras no JID principal; tentando JID alternativo.',
        );
        await sock.sendMessage(alternateJid, { disappearingMessagesInChat: seconds });
        return;
      }
      throw error;
    }
  },
  async sendText(jid, text) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, { text });
  },
  async block(jid) {
    const sock = await waitForSocket();
    const isLid = jid.endsWith('@lid');
    const pn = isLid ? lidToPn.get(jid) : jid;
    const lid = isLid ? jid : pnToLid.get(jid) ?? jid;

    const itemAttrs: Record<string, string> = { action: 'block', jid: lid };
    if (pn) {
      itemAttrs.pn_jid = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`;
    }

    try {
      await (sock as unknown as { query: (node: unknown) => Promise<unknown> }).query({
        tag: 'iq',
        attrs: {
          xmlns: 'blocklist',
          to: 's.whatsapp.net',
          type: 'set',
        },
        content: [
          {
            tag: 'item',
            attrs: itemAttrs,
          },
        ],
      });
      logger.info({ jid, itemAttrs }, 'Bloqueio aplicado com sucesso via IQ blocklist.');
    } catch (err) {
      logger.warn(
        { jid, itemAttrs, err: describeError(err) },
        'Falha no IQ blocklist; tentando fallback sock.updateBlockStatus.',
      );
      await sock.updateBlockStatus(pn ?? jid, 'block');
    }
  },
};

const guard = new EphemeralGuard({
  config,
  state,
  audit,
  messages,
  actions,
  notifier,
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
  isSelfJid: (jid) => isSelfJid(jid),
});

const antiDeleteActions: AntiDeleteActions = {
  async sendText(jid, text) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, { text });
  },
  async sendImage(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      image: payload.buffer,
      ...(payload.caption ? { caption: payload.caption } : {}),
      ...(payload.mimetype ? { mimetype: payload.mimetype } : {}),
    });
  },
  async sendVideo(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      video: payload.buffer,
      ...(payload.caption ? { caption: payload.caption } : {}),
      ...(payload.mimetype ? { mimetype: payload.mimetype } : {}),
      ...(payload.gifPlayback ? { gifPlayback: true } : {}),
      ...(payload.ptv ? { ptv: true } : {}),
    });
  },
  async sendAudio(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      audio: payload.buffer,
      mimetype: payload.mimetype ?? 'audio/ogg; codecs=opus',
      ...(payload.ptt !== undefined ? { ptt: payload.ptt } : {}),
      ...(payload.seconds !== undefined ? { seconds: payload.seconds } : {}),
    });
  },
  async sendSticker(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      sticker: payload.buffer,
      ...(payload.isAnimated !== undefined ? { isAnimated: payload.isAnimated } : {}),
    });
  },
  async sendDocument(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      document: payload.buffer,
      mimetype: payload.mimetype,
      ...(payload.fileName ? { fileName: payload.fileName } : {}),
      ...(payload.caption ? { caption: payload.caption } : {}),
    });
  },
  async sendLocation(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      location: {
        degreesLatitude: payload.latitude,
        degreesLongitude: payload.longitude,
        ...(payload.name ? { name: payload.name } : {}),
        ...(payload.address ? { address: payload.address } : {}),
      },
    });
  },
  async sendContacts(jid, payload) {
    const sock = await waitForSocket();
    await sock.sendMessage(jid, {
      contacts: {
        ...(payload.displayName ? { displayName: payload.displayName } : {}),
        contacts: payload.contacts.map((contact) => ({
          ...(contact.displayName ? { displayName: contact.displayName } : {}),
          vcard: contact.vcard,
        })),
      },
    });
  },
};

const redisStore = config.redisUrl
  ? new RedisAntiDeleteStore({
      url: config.redisUrl,
      keyPrefix: config.redisKeyPrefix,
      timeoutMs: config.redisTimeoutMs,
      logger,
    })
  : undefined;

const antiDelete = new AntiDeleteGuard({
  config,
  actions: antiDeleteActions,
  messages,
  ...(redisStore ? { store: redisStore } : {}),
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
  notifier,
  notifyGroup: async (jid: string, content: CapturedContent) => {
    if (!notifier.enabled) {
      return;
    }
    const author = content.kind === 'text' ? '' : ' (autor desconhecido)';
    const groupName = jid.replace('@g.us', '');
    let text = `🗑️ *Mensagem apagada no grupo* ${groupName}${author}`;
    if (content.kind === 'text') {
      text += `\n\n${content.text}`;
    } else if ('caption' in content && content.caption) {
      text += `\n\n${content.caption}`;
    } else {
      text += ` (${content.kind})`;
    }
    await notifier.send(text);
  },
  notifyEdit: async (jid: string, originalText: string, editedText: string) => {
    if (!notifier.enabled) {
      return;
    }
    const resolvedJid = lidToPn.get(jid) ?? jid;
    const origin = resolvedJid.endsWith('@g.us')
      ? `Grupo ${resolvedJid.replace('@g.us', '')}`
      : formatPhoneFromJid(resolvedJid);
    const text = [
      '✏️ <b>[Cansei] Mensagem editada</b>',
      `<b>Origem:</b> <code>${escapeHtml(origin)}</code>`,
      '',
      `<b>Original:</b> ${escapeHtml(originalText)}`,
      `<b>Editada:</b> ${escapeHtml(editedText)}`,
    ].join('\n');
    await notifier.send(text);
  },
});

const whisperActions: WhisperActions = {
  async replyText(jid, text, _quotedMessage, meta) {
    if (!notifier.enabled) {
      logger.warn(
        { jid, messageId: meta?.messageId },
        'Audio transcrito, mas Telegram nao esta configurado; transcricao descartada.',
      );
      return;
    }
    const sent = await notifier.notifyAudioTranscription({
      jid,
      text,
      ...(meta?.summarized !== undefined ? { summarized: meta.summarized } : {}),
      ...(meta?.seconds !== undefined ? { seconds: meta.seconds } : {}),
      ...(meta?.senderName ? { senderName: meta.senderName } : {}),
      ...(meta?.participant ? { participant: meta.participant } : {}),
    });
    if (!sent) {
      throw new Error('Falha ao enviar transcricao de audio para o Telegram.');
    }
  },
};

const whisper = new WhisperTranscriber({
  config,
  actions: whisperActions,
  summarizer: messages,
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
});

const callGuard = new CallGuard({
  config,
  messages,
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
  actions: {
    async rejectCall(callId, callFrom) {
      const sock = await waitForSocket();
      await sock.rejectCall(callId, callFrom);
    },
    async sendText(jid, text) {
      const sock = await waitForSocket();
      await sock.sendMessage(jid, { text });
    },
    async notifyRejected({ jid, isVideo }) {
      if (!notifier.enabled) {
        return;
      }
      const resolvedJid = lidToPn.get(jid) ?? jid;
      const phone = formatPhoneFromJid(resolvedJid);
      const kindLabel = isVideo ? 'vídeo' : 'voz';
      const text = [
        '📵 <b>[Cansei] Ligação recusada</b>',
        `<b>Contato:</b> <code>${escapeHtml(phone)}</code>`,
        `<b>Tipo:</b> chamada de ${kindLabel}`,
      ].join('\n');
      await notifier.send(text);
    },
  },
});

const NO_HELLO_STRIKE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

const noHello = new NoHelloGuard({
  config,
  messages,
  judge: messages,
  logger,
  resolveJid: (jid) => lidToPn.get(jid) ?? pnToLid.get(jid),
  ...(redisStore
    ? {
        strikeStore: {
          increment: (contactKey: string) =>
            redisStore.incrementCounter(`cansei:nohello:strikes:${contactKey}`, NO_HELLO_STRIKE_TTL_MS),
        },
      }
    : {}),
  actions: {
    async sendText(jid, text) {
      const sock = await waitForSocket();
      await sock.sendMessage(jid, { text });
    },
  },
});

const WHISPER_MAX_MESSAGE_AGE_MS = 5 * 60 * 1000;
const VIEW_ONCE_MAX_MESSAGE_AGE_MS = 5 * 60 * 1000;
const MAX_RECENT_AUDIO_MESSAGES = 500;
const MAX_HANDLED_VIEW_ONCE_IDS = 1_000;
const recentAudioMessages = new Map<string, WAMessage>();
const handledViewOnceIds = new Set<string>();

function trackViewOnceHandled(key: string): boolean {
  if (handledViewOnceIds.has(key)) {
    return false;
  }
  handledViewOnceIds.add(key);
  if (handledViewOnceIds.size > MAX_HANDLED_VIEW_ONCE_IDS) {
    const oldest = handledViewOnceIds.values().next().value;
    if (oldest !== undefined) {
      handledViewOnceIds.delete(oldest);
    }
  }
  return true;
}

function isViewOnceMessage(
  msg: WAMessage,
  content: proto.IMessage | null | undefined,
): boolean {
  const keyIsViewOnce = Boolean(
    (msg.key as { isViewOnce?: boolean } | undefined)?.isViewOnce,
  );
  if (keyIsViewOnce) {
    return true;
  }
  if (isViewOnceWrapper(msg.message)) {
    return true;
  }
  return Boolean(
    content?.imageMessage?.viewOnce ||
      content?.videoMessage?.viewOnce ||
      content?.ptvMessage?.viewOnce ||
      content?.audioMessage?.viewOnce,
  );
}

async function handleViewOnceAutoReply(rawJid: string, msg: WAMessage): Promise<void> {
  if (!config.viewOnceAutoReplyEnabled || !normalizeIndividualJid(rawJid)) {
    return;
  }

  const tsSec = readNumericField(msg.messageTimestamp);
  const msgAgeMs = tsSec !== undefined ? Date.now() - tsSec * 1000 : 0;
  if (msgAgeMs > VIEW_ONCE_MAX_MESSAGE_AGE_MS) {
    return;
  }

  const messageId = msg.key?.id;
  if (messageId && !trackViewOnceHandled(`${rawJid}::${messageId}`)) {
    return;
  }

  const generated = await messages.generateViewOnceRejection();
  const sock = await waitForSocket();
  await sock.sendMessage(rawJid, { text: generated.text });
  logger.info(
    { jid: rawJid, messageId, source: generated.source },
    'Aviso automatico de midia viewOnce enviado no chat.',
  );
}

function rememberAudioMessage(jid: string, messageId: string, msg: WAMessage): void {
  const key = `${jid}::${messageId}`;
  recentAudioMessages.delete(key);
  recentAudioMessages.set(key, msg);
  if (recentAudioMessages.size > MAX_RECENT_AUDIO_MESSAGES) {
    const oldest = recentAudioMessages.keys().next().value;
    if (oldest !== undefined) {
      recentAudioMessages.delete(oldest);
    }
  }
}

function findRecentAudioMessage(jid: string, messageId: string): WAMessage | undefined {
  const direct = recentAudioMessages.get(`${jid}::${messageId}`);
  if (direct) {
    return direct;
  }
  const alternate = lidToPn.get(jid) ?? pnToLid.get(jid);
  if (alternate) {
    return recentAudioMessages.get(`${alternate}::${messageId}`);
  }
  return undefined;
}

function extractEditedText(editedMessage: proto.IMessage | null | undefined): string | null {
  if (!editedMessage) {
    return null;
  }
  const inner = normalizeMessageContent(editedMessage) ?? editedMessage;
  if (typeof inner.conversation === 'string' && inner.conversation.trim().length > 0) {
    return inner.conversation;
  }
  if (inner.extendedTextMessage?.text) {
    return inner.extendedTextMessage.text;
  }
  if (inner.imageMessage?.caption) {
    return inner.imageMessage.caption;
  }
  if (inner.videoMessage?.caption) {
    return inner.videoMessage.caption;
  }
  if (inner.documentMessage?.caption) {
    return inner.documentMessage.caption;
  }
  return null;
}

async function handleWhisperReactionTrigger(
  sock: WASocket,
  rawJid: string,
  reactionKey: proto.IMessageKey,
): Promise<void> {
  const targetId = reactionKey.id;
  if (!targetId) {
    return;
  }

  const targetJid = reactionKey.remoteJid || rawJid;
  const recentMsg = findRecentAudioMessage(targetJid, targetId);
  if (recentMsg) {
    const recentContent = normalizeMessageContent(recentMsg.message);
    const aud = recentContent?.audioMessage;
    if (aud) {
      const audioDownloadPromise = downloadMediaSafely(
        sock,
        recentMsg,
        readNumericField(aud.fileLength),
        config.whisperMaxAudioBytes,
      );
      whisper.enqueue(
        {
          jid: targetJid,
          messageId: targetId,
          quotedMessage: recentMsg,
          messageKey: recentMsg.key,
          ...(recentMsg.pushName ? { senderName: recentMsg.pushName } : {}),
          ...(recentMsg.key?.participant ? { participant: recentMsg.key.participant } : {}),
          ...(aud.mimetype ? { mimetype: aud.mimetype } : {}),
          ...(typeof aud.seconds === 'number' ? { seconds: aud.seconds } : {}),
          downloadAudio: () => audioDownloadPromise,
        },
        { force: true },
      );
      return;
    }
  }

  const cached = await antiDelete.getCachedEntry(targetJid, targetId);
  if (cached && cached.content.kind === 'audio' && cached.content.buffer) {
    const audioContent = cached.content;
    const stubQuoted: WAMessage = {
      key: reactionKey,
      message: { audioMessage: {} },
    };
    whisper.enqueue(
      {
        jid: targetJid,
        messageId: targetId,
        quotedMessage: stubQuoted,
        messageKey: reactionKey,
        ...(reactionKey.participant ? { participant: reactionKey.participant } : {}),
        ...(audioContent.mimetype ? { mimetype: audioContent.mimetype } : {}),
        ...(typeof audioContent.seconds === 'number' ? { seconds: audioContent.seconds } : {}),
        downloadAudio: async () => ({ buffer: audioContent.buffer }),
      },
      { force: true },
    );
    return;
  }

  logger.debug(
    { jid: targetJid, messageId: targetId },
    'Reacao gatilho do Whisper recebida, mas o audio nao esta disponivel no cache.',
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function findContextExpiration(message: proto.IMessage | null | undefined): number | undefined {
  if (!message) {
    return undefined;
  }
  for (const key of Object.keys(message)) {
    const field = (message as Record<string, unknown>)[key];
    if (field && typeof field === 'object' && field !== null) {
      const contextInfo = (field as { contextInfo?: { expiration?: number } }).contextInfo;
      if (typeof contextInfo?.expiration === 'number' && contextInfo.expiration > 0) {
        return contextInfo.expiration;
      }
    }
  }
  return undefined;
}

function extractMessageExpiration(msg: proto.IWebMessageInfo): number | undefined {
  const message = msg.message;
  if (!message) {
    return undefined;
  }

  // 1. Mensagem empacotada explicitamente como ephemeralMessage
  if (message.ephemeralMessage) {
    const inner = message.ephemeralMessage.message;
    const innerExp = findContextExpiration(inner);
    return innerExp !== undefined && innerExp > 0 ? innerExp : 604800;
  }

  // 2. Procura expiration no contextInfo de submensagens
  const exp = findContextExpiration(message);
  if (exp !== undefined && exp > 0) {
    return exp;
  }

  // 3. Mensagem normal sem ephemeralMessage nem contextInfo.expiration => chat com efemero desativado!
  return 0;
}

function readExpiration(value: unknown): number | undefined {
  if (value === null || value === 0) {
    return 0;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function readChatId(value: unknown): string | null {
  const record = asRecord(value);
  const id = record?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function observeSafely(
  jid: string,
  expiration: number | null,
  source: 'update' | 'history' | 'upsert',
): void {
  void guard.observe(jid, expiration, source).catch((error: unknown) => {
    logger.error({ err: describeError(error), jid }, 'Falha ao processar evento de chat.');
  });
}

function observeChat(value: unknown, source: 'history' | 'upsert'): void {
  const record = asRecord(value);
  if (!record) {
    return;
  }

  const jid = readChatId(record);
  const expiration = readExpiration(record.ephemeralExpiration);
  if (!jid || expiration === undefined) {
    return;
  }

  observeSafely(jid, expiration, source);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readNumericField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (value && typeof value === 'object' && 'toNumber' in value) {
    const fn = (value as { toNumber?: unknown }).toNumber;
    if (typeof fn === 'function') {
      const converted = (fn as () => number).call(value);
      return Number.isFinite(converted) ? converted : undefined;
    }
  }
  return undefined;
}

function isViewOnceWrapper(message: proto.IMessage | null | undefined): boolean {
  if (!message) {
    return false;
  }
  if (
    message.viewOnceMessage ||
    message.viewOnceMessageV2 ||
    message.viewOnceMessageV2Extension
  ) {
    return true;
  }
  const ephemeralInner = message.ephemeralMessage?.message;
  return Boolean(
    ephemeralInner?.viewOnceMessage ||
      ephemeralInner?.viewOnceMessageV2 ||
      ephemeralInner?.viewOnceMessageV2Extension,
  );
}

async function downloadMediaSafely(
  sock: WASocket,
  msg: WAMessage,
  declaredLength: number | undefined,
  maxBytes = config.antiDeleteMaxMediaBytes,
): Promise<{ buffer?: Buffer; skippedReason?: 'too_large' | 'download_failed' }> {
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    return { skippedReason: 'too_large' };
  }

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      {
        logger: baileysLogger,
        reuploadRequest: sock.updateMediaMessage,
      },
    );
    if (buffer.byteLength > maxBytes) {
      return { skippedReason: 'too_large' };
    }
    return { buffer };
  } catch (error) {
    logger.warn(
      { err: describeError(error), messageId: msg.key?.id },
      'Falha ao baixar midia da mensagem.',
    );
    return { skippedReason: 'download_failed' };
  }
}

async function extractCapturedContent(
  sock: WASocket,
  msg: WAMessage,
  content: proto.IMessage,
): Promise<CapturedContent | null> {
  const contentType = getContentType(content);
  if (
    !contentType ||
    contentType === 'protocolMessage' ||
    contentType === 'reactionMessage' ||
    contentType === 'senderKeyDistributionMessage' ||
    contentType === 'messageContextInfo'
  ) {
    return null;
  }

  const viewOnce = isViewOnceWrapper(msg.message);

  if (typeof content.conversation === 'string' && content.conversation.length > 0) {
    return { kind: 'text', text: content.conversation };
  }

  if (content.extendedTextMessage?.text) {
    return { kind: 'text', text: content.extendedTextMessage.text };
  }

  if (content.imageMessage) {
    const img = content.imageMessage;
    const media = await downloadMediaSafely(sock, msg, readNumericField(img.fileLength));
    return {
      kind: 'image',
      ...(media.buffer ? { buffer: media.buffer } : {}),
      ...(media.skippedReason ? { skippedReason: media.skippedReason } : {}),
      ...(img.mimetype ? { mimetype: img.mimetype } : {}),
      ...(img.caption ? { caption: img.caption } : {}),
      ...(viewOnce || img.viewOnce ? { viewOnce: true } : {}),
    };
  }

  const videoMsg = content.videoMessage ?? content.ptvMessage;
  if (videoMsg) {
    const isPtv = Boolean(content.ptvMessage && !content.videoMessage);
    const media = await downloadMediaSafely(sock, msg, readNumericField(videoMsg.fileLength));
    return {
      kind: 'video',
      ...(media.buffer ? { buffer: media.buffer } : {}),
      ...(media.skippedReason ? { skippedReason: media.skippedReason } : {}),
      ...(videoMsg.mimetype ? { mimetype: videoMsg.mimetype } : {}),
      ...(videoMsg.caption ? { caption: videoMsg.caption } : {}),
      ...(videoMsg.gifPlayback ? { gifPlayback: true } : {}),
      ...(isPtv ? { ptv: true } : {}),
      ...(viewOnce || videoMsg.viewOnce ? { viewOnce: true } : {}),
    };
  }

  if (content.audioMessage) {
    const aud = content.audioMessage;
    const media = await downloadMediaSafely(sock, msg, readNumericField(aud.fileLength));
    return {
      kind: 'audio',
      ...(media.buffer ? { buffer: media.buffer } : {}),
      ...(media.skippedReason ? { skippedReason: media.skippedReason } : {}),
      ...(aud.mimetype ? { mimetype: aud.mimetype } : {}),
      ...(aud.ptt !== null && aud.ptt !== undefined ? { ptt: Boolean(aud.ptt) } : {}),
      ...(typeof aud.seconds === 'number' ? { seconds: aud.seconds } : {}),
      ...(viewOnce || aud.viewOnce ? { viewOnce: true } : {}),
    };
  }

  if (content.stickerMessage) {
    const stk = content.stickerMessage;
    const media = await downloadMediaSafely(sock, msg, readNumericField(stk.fileLength));
    return {
      kind: 'sticker',
      ...(media.buffer ? { buffer: media.buffer } : {}),
      ...(media.skippedReason ? { skippedReason: media.skippedReason } : {}),
      ...(stk.mimetype ? { mimetype: stk.mimetype } : {}),
      ...(stk.isAnimated !== null && stk.isAnimated !== undefined
        ? { isAnimated: Boolean(stk.isAnimated) }
        : {}),
    };
  }

  if (content.documentMessage) {
    const doc = content.documentMessage;
    const media = await downloadMediaSafely(sock, msg, readNumericField(doc.fileLength));
    return {
      kind: 'document',
      ...(media.buffer ? { buffer: media.buffer } : {}),
      ...(media.skippedReason ? { skippedReason: media.skippedReason } : {}),
      ...(doc.mimetype ? { mimetype: doc.mimetype } : {}),
      ...(doc.fileName ? { fileName: doc.fileName } : {}),
      ...(doc.caption ? { caption: doc.caption } : {}),
    };
  }

  if (content.locationMessage) {
    const loc = content.locationMessage;
    if (
      typeof loc.degreesLatitude === 'number' &&
      typeof loc.degreesLongitude === 'number'
    ) {
      return {
        kind: 'location',
        latitude: loc.degreesLatitude,
        longitude: loc.degreesLongitude,
        ...(loc.name ? { name: loc.name } : {}),
        ...(loc.address ? { address: loc.address } : {}),
      };
    }
  }

  if (content.liveLocationMessage) {
    const loc = content.liveLocationMessage;
    if (
      typeof loc.degreesLatitude === 'number' &&
      typeof loc.degreesLongitude === 'number'
    ) {
      return {
        kind: 'location',
        latitude: loc.degreesLatitude,
        longitude: loc.degreesLongitude,
        ...(loc.caption ? { caption: loc.caption } : {}),
        live: true,
      };
    }
  }

  if (content.contactMessage?.vcard) {
    return {
      kind: 'contact',
      contacts: [
        {
          ...(content.contactMessage.displayName
            ? { displayName: content.contactMessage.displayName }
            : {}),
          vcard: content.contactMessage.vcard,
        },
      ],
    };
  }

  if (content.contactsArrayMessage?.contacts?.length) {
    const contacts = content.contactsArrayMessage.contacts
      .filter((c): c is proto.Message.IContactMessage & { vcard: string } => Boolean(c.vcard))
      .map((c) => ({
        ...(c.displayName ? { displayName: c.displayName } : {}),
        vcard: c.vcard,
      }));
    if (contacts.length > 0) {
      return { kind: 'contact', contacts };
    }
  }

  const poll =
    content.pollCreationMessage ??
    content.pollCreationMessageV2 ??
    content.pollCreationMessageV3;
  if (poll?.name) {
    const options = (poll.options ?? [])
      .map((opt) => opt.optionName)
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    return { kind: 'poll', name: poll.name, options };
  }

  return { kind: 'unknown', contentType: String(contentType) };
}

function getStatusCode(error: unknown): number | undefined {
  const output = asRecord(asRecord(error)?.output);
  const statusCode = output?.statusCode;
  return typeof statusCode === 'number' ? statusCode : undefined;
}

function shouldIgnoreChatJid(jid: string | null | undefined): boolean {
  if (!jid) {
    return true;
  }
  return Boolean(
    isJidNewsletter(jid) ||
      isJidBroadcast(jid) ||
      isJidStatusBroadcast(jid),
  );
}

/**
 * A API de eventos do Baileys e nao oficial: os payloads sao lidos de forma
 * defensiva e campos ausentes/invalidos sao ignorados.
 */
function bindSocketEvents(sock: WASocket): void {
  sock.ws.on('CB:message', (node: BinaryNode) => {
    if (!config.viewOnceAutoReplyEnabled) {
      return;
    }
    const attrs = node?.attrs;
    const from = attrs?.from;
    if (!from || attrs.recipient || attrs.offline || shouldIgnoreChatJid(from)) {
      return;
    }
    // Estritamente 1x1 (@s.whatsapp.net ou @lid), nunca grupos ou canais.
    if (!normalizeIndividualJid(from) || isSelfJid(from, sock)) {
      return;
    }
    const children = Array.isArray(node.content) ? node.content : [];
    const hasViewOnceUnavailable = children.some(
      (child) =>
        child &&
        typeof child === 'object' &&
        (child as BinaryNode).tag === 'unavailable' &&
        (child as BinaryNode).attrs?.type === 'view_once',
    );
    if (!hasViewOnceUnavailable) {
      return;
    }

    const messageId = attrs.id;
    const tsSec = attrs.t ? Number(attrs.t) : undefined;
    const stubMsg: WAMessage = {
      key: {
        remoteJid: from,
        fromMe: false,
        id: messageId,
      },
      ...(tsSec !== undefined && Number.isFinite(tsSec) ? { messageTimestamp: tsSec } : {}),
    };

    logger.debug(
      { jid: from, messageId },
      'Stanza <unavailable type="view_once"/> detectada via CB:message.',
    );
    void handleViewOnceAutoReply(from, stubMsg).catch((error: unknown) => {
      logger.error(
        { err: describeError(error), jid: from, messageId },
        'Falha ao enviar aviso automatico de midia viewOnce via CB:message.',
      );
    });
  });

  sock.ev.on('creds.update', () => {
    void saveCredsSafely();
  });

  sock.ev.on('connection.update', (update: Partial<ConnectionState>) => {
    void handleConnectionUpdate(sock, update);
  });

  sock.ev.on('call', (calls: WACallEvent[]) => {
    for (const call of calls) {
      if (!call?.id || !call?.from || shouldIgnoreChatJid(call.from)) {
        continue;
      }
      void callGuard.handleCall(call).catch((error: unknown) => {
        logger.error(
          { err: describeError(error), jid: call.from, callId: call.id },
          'Falha inesperada ao processar evento de ligacao.',
        );
      });
    }
  });

  sock.ev.on('chats.update', (updates) => {
    for (const update of updates) {
      const jid = readChatId(update);
      if (!jid || shouldIgnoreChatJid(jid)) {
        continue;
      }
      const pnJid = asRecord(update)?.pnJid;
      registerJidPair(jid, pnJid);
      const rawExp = asRecord(update)?.ephemeralExpiration;
      const expiration = readExpiration(rawExp);
      if (expiration === undefined || isSelfJid(jid, sock)) {
        continue;
      }
      logger.info({ jid, expiration, rawExp }, 'Evento de chat recebido via chats.update.');
      observeSafely(jid, expiration, 'update');
    }
  });

  sock.ev.on('messages.upsert', ({ messages: upsertedMessages }) => {
    for (const msg of upsertedMessages) {
      const rawJid = msg.key?.remoteJid;
      if (!rawJid || shouldIgnoreChatJid(rawJid)) {
        continue;
      }

      const keyRecord = msg.key as Record<string, unknown> | undefined;
      registerJidPair(
        rawJid,
        keyRecord?.remoteJidAlt ??
          keyRecord?.senderPn ??
          (msg as unknown as Record<string, unknown>).senderPn,
      );
      registerJidPair(
        msg.key?.participant,
        keyRecord?.participantAlt ?? keyRecord?.participantPn,
      );

      const content = normalizeMessageContent(msg.message);
      const protocolMsg = content?.protocolMessage;
      const editProto =
        protocolMsg && protocolMsg.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
          ? protocolMsg
          : msg.message?.editedMessage?.message?.protocolMessage;

      if (!protocolMsg && !msg.key?.fromMe && isViewOnceMessage(msg, content)) {
        void handleViewOnceAutoReply(rawJid, msg).catch((error: unknown) => {
          logger.error(
            { err: describeError(error), jid: rawJid, messageId: msg.key?.id },
            'Falha ao enviar aviso automatico de midia viewOnce.',
          );
        });
        continue;
      }

      if (msg.key?.id && content?.audioMessage) {
        rememberAudioMessage(rawJid, msg.key.id, msg);
      }

      if (content?.reactionMessage && msg.key?.fromMe) {
        const reaction = content.reactionMessage;
        if (reaction.key && whisper.isTriggerEmoji(reaction.text)) {
          void handleWhisperReactionTrigger(sock, rawJid, reaction.key).catch((error: unknown) => {
            logger.error(
              { err: describeError(error), jid: rawJid, messageId: reaction.key?.id },
              'Falha ao processar reacao gatilho do Whisper.',
            );
          });
        }
        continue;
      }

      if (editProto && editProto.key?.id) {
        if (!msg.key?.fromMe && !editProto.key.fromMe) {
          const editedText = extractEditedText(editProto.editedMessage);
          if (editedText) {
            void antiDelete
              .handleEdit(rawJid, editProto.key.id, editedText)
              .catch((error: unknown) => {
                logger.error(
                  { err: describeError(error), jid: rawJid, messageId: editProto.key?.id },
                  'Falha ao processar mensagem editada.',
                );
              });
          }
        }
        continue;
      }

      if (
        protocolMsg &&
        protocolMsg.type === proto.Message.ProtocolMessage.Type.REVOKE
      ) {
        const revokedId = protocolMsg.key?.id;
        if (revokedId && !msg.key?.fromMe && !protocolMsg.key?.fromMe) {
          void antiDelete.handleRevoke(rawJid, revokedId).catch((error: unknown) => {
            logger.error(
              { err: describeError(error), jid: rawJid, messageId: revokedId },
              'Falha ao processar mensagem apagada.',
            );
          });
        }
      } else if (
        protocolMsg &&
        (protocolMsg.type === proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING ||
          protocolMsg.type === proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE ||
          (typeof protocolMsg.ephemeralExpiration === 'number' &&
            Number.isFinite(protocolMsg.ephemeralExpiration)))
      ) {
        if (isSelfJid(rawJid, sock)) {
          continue;
        }
        const expiration = readExpiration(protocolMsg.ephemeralExpiration) ?? 0;
        logger.info(
          {
            jid: rawJid,
            expiration,
            rawExpiration: protocolMsg.ephemeralExpiration,
            protocolType: protocolMsg.type,
            fromMe: msg.key?.fromMe,
          },
          'Evento de mensagens efemeras recebido via messages.upsert.',
        );
        observeSafely(rawJid, expiration, 'update');
      } else if (!protocolMsg && msg.key?.fromMe && msg.message) {
        noHello.observeOutgoing(rawJid);
      } else if (!protocolMsg && !msg.key?.fromMe && msg.message) {
        const msgExp = extractMessageExpiration(msg);
        if (msgExp !== undefined) {
          void guard.ensureEnabledOnMessage(rawJid, msgExp).catch((error: unknown) => {
            logger.error(
              { err: describeError(error), jid: rawJid },
              'Falha ao verificar/ativar efemero em mensagem normal.',
            );
          });
        }

        const messageId = msg.key?.id;
        const tsSec = readNumericField(msg.messageTimestamp);
        const msgAgeMs = tsSec !== undefined ? Date.now() - tsSec * 1000 : 0;

        if (msgAgeMs <= WHISPER_MAX_MESSAGE_AGE_MS) {
          const incomingText =
            typeof content?.conversation === 'string'
              ? content.conversation
              : content?.extendedTextMessage?.text ?? undefined;
          noHello.observeIncoming(rawJid, incomingText);
        }

        if (messageId && content && antiDelete.shouldMonitor(rawJid)) {
          if (msgAgeMs <= config.antiDeleteTtlMs) {
            void antiDelete
              .captureAsync(rawJid, messageId, () => extractCapturedContent(sock, msg, content))
              .catch((error: unknown) => {
                logger.error(
                  { err: describeError(error), jid: rawJid, messageId },
                  'Falha inesperada ao capturar mensagem para anti-delete.',
                );
              });
          }
        }

        if (
          messageId &&
          content?.audioMessage &&
          whisper.shouldTranscribe(rawJid) &&
          msgAgeMs <= WHISPER_MAX_MESSAGE_AGE_MS
        ) {
          const aud = content.audioMessage;
          const audioDownloadPromise = downloadMediaSafely(
            sock,
            msg,
            readNumericField(aud.fileLength),
            config.whisperMaxAudioBytes,
          );
          whisper.enqueue({
            jid: rawJid,
            messageId,
            quotedMessage: msg,
            messageKey: msg.key,
            ...(msg.pushName ? { senderName: msg.pushName } : {}),
            ...(msg.key?.participant ? { participant: msg.key.participant } : {}),
            ...(aud.mimetype ? { mimetype: aud.mimetype } : {}),
            ...(typeof aud.seconds === 'number' ? { seconds: aud.seconds } : {}),
            downloadAudio: () => audioDownloadPromise,
          });
        }
      }
    }
  });

  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      const rawJid = key?.remoteJid;
      if (!rawJid || shouldIgnoreChatJid(rawJid)) {
        continue;
      }

      const keyRecord = key as Record<string, unknown> | undefined;
      registerJidPair(rawJid, keyRecord?.remoteJidAlt ?? keyRecord?.senderPn);
      registerJidPair(key?.participant, keyRecord?.participantAlt ?? keyRecord?.participantPn);

      if (update?.messageStubType === WAMessageStubType.REVOKE) {
        const revokedId = key?.id;
        if (revokedId && !key?.fromMe && !update?.key?.fromMe) {
          logger.debug(
            { jid: rawJid, messageId: revokedId },
            'Evento de revogacao recebido via messages.update.',
          );
          void antiDelete.handleRevoke(rawJid, revokedId).catch((error: unknown) => {
            logger.error(
              { err: describeError(error), jid: rawJid, messageId: revokedId },
              'Falha ao processar mensagem apagada via messages.update.',
            );
          });
        }
      }
    }
  });

  sock.ev.on('chats.upsert', (chats: Chat[]) => {
    for (const chat of chats) {
      const id = readChatId(chat);
      if (!id || shouldIgnoreChatJid(id)) {
        continue;
      }
      const pn = asRecord(chat)?.pnJid;
      registerJidPair(id, pn);
      observeChat(chat, 'upsert');
    }
  });

  sock.ev.on('messaging-history.set', (event) => {
    const chats = asRecord(event)?.chats;
    if (!Array.isArray(chats)) {
      return;
    }
    for (const chat of chats) {
      const id = readChatId(chat);
      if (!id || shouldIgnoreChatJid(id)) {
        continue;
      }
      const pn = asRecord(chat)?.pnJid;
      registerJidPair(id, pn);
      observeChat(chat, 'history');
    }
  });

  sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
    registerJidPair(lid, pn);
    logger.debug({ lid, pn }, 'Mapeamento LID <-> PN registrado via lid-mapping.update.');
  });

  sock.ev.on('contacts.upsert' as never, ((contacts: unknown[]) => {
    for (const c of contacts) {
      const rec = asRecord(c);
      const id = typeof rec?.id === 'string' ? rec.id : null;
      const lid = typeof rec?.lid === 'string' ? rec.lid : null;
      if (id && lid) {
        registerJidPair(lid, id);
        logger.debug({ id, lid }, 'Mapeamento Contato -> LID registrado via contacts.upsert.');
      }
    }
  }) as never);

  sock.ev.on('contacts.update' as never, ((updates: unknown[]) => {
    for (const u of updates) {
      const rec = asRecord(u);
      const id = typeof rec?.id === 'string' ? rec.id : null;
      const lid = typeof rec?.lid === 'string' ? rec.lid : null;
      if (id && lid) {
        registerJidPair(lid, id);
        logger.debug({ id, lid }, 'Mapeamento Contato -> LID registrado via contacts.update.');
      }
    }
  }) as never);
}

let saveCreds: (() => Promise<void>) | null = null;

async function saveCredsSafely(): Promise<void> {
  if (!saveCreds) {
    return;
  }
  try {
    await saveCreds();
  } catch (error) {
    logger.error({ err: describeError(error) }, 'Falha ao salvar credenciais do WhatsApp.');
  }
}

async function loadAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  if (!primaryRedis) {
    return useMultiFileAuthState(config.authDir);
  }

  const authStore = new RedisAuthStore({
    kv: primaryRedis,
    keyPrefix: config.redisStatePrefix,
    codec: BufferJSON,
  });
  const creds = await authStore.loadCreds(initAuthCreds);

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data = await authStore.getKeys(type, ids, (keyType, value) => {
            if (keyType === 'app-state-sync-key' && value && typeof value === 'object') {
              return proto.Message.AppStateSyncKeyData.fromObject(
                value as Record<string, unknown>,
              );
            }
            return value;
          });
          return data as { [id: string]: SignalDataTypeMap[T] };
        },
        set: async (data: SignalDataSet) => {
          await authStore.setKeys(
            data as Record<string, Record<string, unknown> | undefined>,
          );
        },
        clear: async () => {
          await authStore.clearKeys();
        },
      },
    },
    saveCreds: () => authStore.saveCreds(creds),
  };
}

async function connect(): Promise<void> {
  if (shuttingDown || connecting) {
    return;
  }

  connecting = true;
  try {
    const { state: authState, saveCreds: persistCreds } = await loadAuthState();
    saveCreds = persistCreds;

    const { version, isLatest } = await fetchLatestWaWebVersion({}).catch(() => ({
      version: [2, 3000, 1056570173] as [number, number, number],
      isLatest: true,
    }));
    logger.info({ version, isLatest }, 'Versao do WhatsApp Web carregada.');

    const sock = makeWASocket({
      version,
      auth: authState,
      browser: Browsers.ubuntu('Chrome'),
      logger: baileysLogger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      fireInitQueries: false,
      shouldIgnoreJid: (jid) => shouldIgnoreChatJid(jid),
    });

    socket = sock;
    bindSocketEvents(sock);
    logger.info('Conexao com o WhatsApp iniciada.');
  } catch (error) {
    logger.error({ err: describeError(error) }, 'Falha ao iniciar a conexao com o WhatsApp.');
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

async function handleConnectionUpdate(
  sock: WASocket,
  update: Partial<ConnectionState>,
): Promise<void> {
  if (shuttingDown) {
    return;
  }

  if (update.qr) {
    logger.info('Escaneie o QR Code abaixo com o WhatsApp da conta monitorada.');
    qrcodeTerminal.generate(update.qr, { small: true });
  }

  if (update.connection === 'open') {
    if (connected) {
      return;
    }
    connected = true;
    reconnectAttempts = 0;
    registerJidPair(sock.user?.id, (sock.user as { lid?: string } | undefined)?.lid);
    logger.info('Conectado ao WhatsApp.');
    flushOpenWaiters();

    void guard.onConnectionOpen().catch((error: unknown) => {
      logger.error(
        { err: describeError(error) },
        'Falha ao remarcar acoes pendentes apos conexao.',
      );
    });
    void syncBlocklist(sock);
    return;
  }

  if (update.connection === 'close') {
    connected = false;
    const statusCode = getStatusCode(update.lastDisconnect?.error);

    if (statusCode === DisconnectReason.loggedOut) {
      logger.error(
        config.storageBackend === 'redis'
          ? `Sessao encerrada pelo WhatsApp (loggedOut). Remova as chaves ${config.redisStatePrefix}auth:* no Redis/Godis e escaneie um novo QR Code.`
          : 'Sessao encerrada pelo WhatsApp (loggedOut). Remova a pasta auth/ e escaneie um novo QR Code.',
      );
      await shutdown(1);
      return;
    }

    logger.warn(
      { statusCode },
      'Conexao encerrada. A reconexao sera tentada automaticamente.',
    );
    scheduleReconnect();
  }
}

async function syncBlocklist(sock: WASocket): Promise<void> {
  try {
    const blocklist = await sock.fetchBlocklist();
    const jids = blocklist.filter(
      (jid): jid is string => typeof jid === 'string' && jid.length > 0,
    );
    await guard.syncBlocked(jids);
    logger.debug({ blockedCount: jids.length }, 'Blocklist da conta sincronizada.');
  } catch (error) {
    logger.warn(
      { err: describeError(error) },
      'Nao foi possivel sincronizar a blocklist da conta; seguindo com o estado local.',
    );
  }
}

function scheduleReconnect(): void {
  if (shuttingDown || reconnectTimer) {
    return;
  }

  const attempt = reconnectAttempts;
  reconnectAttempts += 1;
  const baseDelay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
  const jitter = randomInt(0, Math.max(1, Math.floor(baseDelay * 0.2)));
  const delayMs = baseDelay + jitter;

  logger.warn({ delayMs, attempt: attempt + 1 }, 'Agendando reconexao.');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delayMs);
}

let shutdownPromise: Promise<void> | null = null;

async function shutdown(exitCode: number): Promise<void> {
  if (shutdownPromise) {
    await shutdownPromise;
    return;
  }

  shuttingDown = true;
  shutdownPromise = (async () => {
    logger.info({ exitCode }, 'Encerrando o cansei.');

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    rejectOpenWaiters(new Error('Processo encerrando.'));

    try {
      await guard.stop();
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Falha ao encerrar o guard.');
    }

    antiDelete.clear();
    recentAudioMessages.clear();
    handledViewOnceIds.clear();
    noHello.stop();
    whisper.stop();

    if (redisStore) {
      try {
        await redisStore.close();
      } catch (error) {
        logger.error({ err: describeError(error) }, 'Falha ao encerrar conexao Redis/Godis.');
      }
    }

    try {
      await state.save();
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Falha ao salvar o estado final.');
    }

    try {
      await audit.flush();
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Falha ao finalizar o log de auditoria.');
    }

    if (primaryRedis) {
      try {
        await primaryRedis.close();
      } catch (error) {
        logger.error(
          { err: describeError(error) },
          'Falha ao encerrar conexao primaria Redis/Godis.',
        );
      }
    }

    try {
      socket?.end(undefined);
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Falha ao encerrar o socket.');
    }

    process.exit(exitCode);
  })();

  await shutdownPromise;
}

async function main(): Promise<void> {
  if (primaryRedis) {
    const primaryOnline = await primaryRedis.ping();
    if (!primaryOnline) {
      throw new Error(
        'Redis/Godis indisponivel para STORAGE_BACKEND=redis. Abortando inicializacao para nao sobrescrever a sessao.',
      );
    }
  }

  await state.load();

  const redisOnline = redisStore ? await redisStore.ping() : false;

  logger.info(
    {
      botName: config.botName,
      storageBackend: config.storageBackend,
      allowAll: config.allowAll,
      allowedContacts: config.allowAll ? 'all' : config.allowedJids.size,
      excludedContacts: config.excludedJids.size,
      ephemeralSeconds: config.ephemeralSeconds,
      cooldownHours: config.cooldownMs / 3_600_000,
      minDelayMinutes: config.minDelayMs / 60_000,
      maxDelayMinutes: config.maxDelayMs / 60_000,
      openaiConfigured: Boolean(config.openaiApiKey),
      telegramConfigured: notifier.enabled,
      antiDeleteEnabled: config.antiDeleteEnabled,
      antiEditEnabled: config.antiEditEnabled,
      viewOnceAutoReplyEnabled: config.viewOnceAutoReplyEnabled,
      callRejectEnabled: config.callRejectEnabled,
      callRejectExcludedContacts: config.callRejectExcludedJids.size,
      noHelloEnabled: config.noHelloEnabled,
      noHelloDelaySeconds: config.noHelloDelayMs / 1_000,
      noHelloIdleMinutes: config.noHelloIdleMs / 60_000,
      noHelloCooldownHours: config.noHelloCooldownMs / 3_600_000,
      antiDeleteAllowAll: config.antiDeleteAllowAll,
      antiDeleteAllowedContacts: config.antiDeleteAllowAll
        ? 'all'
        : config.antiDeleteAllowedJids.size,
      antiDeleteExcludedContacts: config.antiDeleteExcludedJids.size,
      antiDeleteTtlHours: config.antiDeleteTtlMs / 3_600_000,
      antiDeleteMaxCacheMb: config.antiDeleteMaxCacheBytes / (1024 * 1024),
      antiDeleteMaxMediaMb: config.antiDeleteMaxMediaBytes / (1024 * 1024),
      antiDeleteMaxMessages: config.antiDeleteMaxMessages,
      antiDeleteStorage: redisStore ? (redisOnline ? 'redis' : 'memory-fallback') : 'memory',
      redisConfigured: Boolean(redisStore),
      whisperEnabled: config.whisperEnabled,
      whisperBaseUrl: config.whisperBaseUrl,
      whisperModel: config.whisperModel,
      whisperLanguage: config.whisperLanguage ?? 'auto',
      whisperMaxQueueSize: config.whisperMaxQueueSize,
      whisperTriggerEmojis: [...config.whisperTriggerEmojis],
      whisperProgressReaction: config.whisperProgressReaction ?? 'none',
      whisperSummaryMinSeconds: config.whisperSummaryMinSeconds,
      whisperSummaryMinChars: config.whisperSummaryMinChars,
    },
    'Configuracao carregada.',
  );

  await guard.init();

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(0);
    });
  }

  process.on('unhandledRejection', (reason) => {
    logger.error({ err: describeError(reason) }, 'Promise rejeitada sem tratamento.');
  });

  await connect();
}

void main().catch((error: unknown) => {
  logger.error({ err: describeError(error) }, 'Falha fatal na inicializacao.');
  process.exitCode = 1;
});
