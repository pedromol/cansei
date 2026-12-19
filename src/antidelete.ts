import type { Logger } from 'pino';
import { isJidGroup } from '@whiskeysockets/baileys';
import { type AppConfig, isJidMonitored, normalizeIndividualJid } from './config.js';
import type { MessageGenerator } from './llm.js';
import type { TelegramNotifier } from './notifier.js';

export type MediaSkipReason = 'too_large' | 'download_failed';

export type CapturedContent =
  | {
      kind: 'text';
      text: string;
    }
  | {
      kind: 'image';
      buffer?: Buffer;
      mimetype?: string;
      caption?: string;
      viewOnce?: boolean;
      skippedReason?: MediaSkipReason;
    }
  | {
      kind: 'video';
      buffer?: Buffer;
      mimetype?: string;
      caption?: string;
      gifPlayback?: boolean;
      ptv?: boolean;
      viewOnce?: boolean;
      skippedReason?: MediaSkipReason;
    }
  | {
      kind: 'audio';
      buffer?: Buffer;
      mimetype?: string;
      ptt?: boolean;
      seconds?: number;
      viewOnce?: boolean;
      skippedReason?: MediaSkipReason;
    }
  | {
      kind: 'sticker';
      buffer?: Buffer;
      mimetype?: string;
      isAnimated?: boolean;
      skippedReason?: MediaSkipReason;
    }
  | {
      kind: 'document';
      buffer?: Buffer;
      mimetype?: string;
      fileName?: string;
      caption?: string;
      skippedReason?: MediaSkipReason;
    }
  | {
      kind: 'location';
      latitude: number;
      longitude: number;
      name?: string;
      address?: string;
      caption?: string;
      live?: boolean;
    }
  | {
      kind: 'contact';
      contacts: Array<{ displayName?: string; vcard: string }>;
    }
  | {
      kind: 'poll';
      name: string;
      options: string[];
    }
  | {
      kind: 'unknown';
      contentType: string;
    };

export interface AntiDeleteActions {
  sendText(jid: string, text: string): Promise<void>;
  sendImage(
    jid: string,
    payload: { buffer: Buffer; caption?: string; mimetype?: string },
  ): Promise<void>;
  sendVideo(
    jid: string,
    payload: {
      buffer: Buffer;
      caption?: string;
      mimetype?: string;
      gifPlayback?: boolean;
      ptv?: boolean;
    },
  ): Promise<void>;
  sendAudio(
    jid: string,
    payload: { buffer: Buffer; mimetype?: string; ptt?: boolean; seconds?: number },
  ): Promise<void>;
  sendSticker(jid: string, payload: { buffer: Buffer; isAnimated?: boolean }): Promise<void>;
  sendDocument(
    jid: string,
    payload: { buffer: Buffer; mimetype: string; fileName?: string; caption?: string },
  ): Promise<void>;
  sendLocation(
    jid: string,
    payload: { latitude: number; longitude: number; name?: string; address?: string },
  ): Promise<void>;
  sendContacts(
    jid: string,
    payload: { displayName?: string; contacts: Array<{ displayName?: string; vcard: string }> },
  ): Promise<void>;
}

export type AntiDeleteConfig = Pick<
  AppConfig,
  | 'antiDeleteEnabled'
  | 'antiDeleteAllowedJids'
  | 'antiDeleteExcludedJids'
  | 'antiDeleteAllowAll'
  | 'antiDeleteTtlMs'
  | 'antiDeleteMaxCacheBytes'
  | 'antiDeleteMaxMediaBytes'
  | 'antiDeleteMaxMessages'
> & {
  antiEditEnabled?: boolean;
};

export interface AntiDeleteCacheEntry {
  jid: string;
  messageId: string;
  content: CapturedContent;
  receivedAt: number;
  byteSize: number;
  authorJid?: string;
}

export interface AntiDeleteStore {
  set(key: string, entry: AntiDeleteCacheEntry, ttlMs: number): Promise<boolean>;
  get(key: string): Promise<AntiDeleteCacheEntry | null>;
  delete(key: string): Promise<void>;
  close?(): Promise<void>;
}

export interface AntiDeleteGuardOptions {
  config: AntiDeleteConfig;
  actions: AntiDeleteActions;
  messages?: Pick<MessageGenerator, 'generateDeletedHeader'>;
  store?: AntiDeleteStore;
  logger: Logger;
  resolveJid?: (jid: string) => string | undefined;
  now?: () => number;
  notifier?: Pick<TelegramNotifier, 'send' | 'enabled'>;
  notifyGroup?: (jid: string, content: CapturedContent) => Promise<void>;
  notifyEdit?: (jid: string, originalText: string, editedText: string) => Promise<void>;
}

const ENTRY_OVERHEAD_BYTES = 256;

function maskJid(jid: string): string {
  const local = jid.split('@')[0] ?? '';
  const domain = jid.includes('@') ? jid.slice(jid.indexOf('@')) : '@s.whatsapp.net';
  return `${local.slice(0, 4)}***${domain}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeCacheKey(jid: string, messageId: string): string {
  return `${jid}::${messageId}`;
}

function estimateContentBytes(content: CapturedContent): number {
  let total = ENTRY_OVERHEAD_BYTES;

  switch (content.kind) {
    case 'text':
      total += Buffer.byteLength(content.text, 'utf8');
      break;
    case 'image':
      total += content.buffer?.byteLength ?? 0;
      total += content.caption ? Buffer.byteLength(content.caption, 'utf8') : 0;
      break;
    case 'video':
      total += content.buffer?.byteLength ?? 0;
      total += content.caption ? Buffer.byteLength(content.caption, 'utf8') : 0;
      break;
    case 'audio':
      total += content.buffer?.byteLength ?? 0;
      break;
    case 'sticker':
      total += content.buffer?.byteLength ?? 0;
      break;
    case 'document':
      total += content.buffer?.byteLength ?? 0;
      total += content.caption ? Buffer.byteLength(content.caption, 'utf8') : 0;
      total += content.fileName ? Buffer.byteLength(content.fileName, 'utf8') : 0;
      break;
    case 'location':
      total += content.name ? Buffer.byteLength(content.name, 'utf8') : 0;
      total += content.address ? Buffer.byteLength(content.address, 'utf8') : 0;
      total += content.caption ? Buffer.byteLength(content.caption, 'utf8') : 0;
      break;
    case 'contact':
      for (const c of content.contacts) {
        total += Buffer.byteLength(c.vcard, 'utf8');
        total += c.displayName ? Buffer.byteLength(c.displayName, 'utf8') : 0;
      }
      break;
    case 'poll':
      total += Buffer.byteLength(content.name, 'utf8');
      for (const opt of content.options) {
        total += Buffer.byteLength(opt, 'utf8');
      }
      break;
    case 'unknown':
      total += Buffer.byteLength(content.contentType, 'utf8');
      break;
  }

  return total;
}

function enforceMediaLimit(content: CapturedContent, maxMediaBytes: number): CapturedContent {
  switch (content.kind) {
    case 'image':
    case 'video':
    case 'audio':
    case 'sticker':
    case 'document':
      if (content.buffer && content.buffer.byteLength > maxMediaBytes) {
        const { buffer: _dropped, ...rest } = content;
        return {
          ...rest,
          skippedReason: 'too_large',
        };
      }
      return content;
    default:
      return content;
  }
}

function formatSkipReason(reason: MediaSkipReason | undefined): string {
  if (reason === 'too_large') {
    return 'arquivo excedeu o limite de memoria';
  }
  return 'nao foi possivel baixar a midia';
}

function formatCaption(header: string, caption?: string): string {
  const trimmed = caption?.trim();
  return trimmed ? `${header}\n\n${trimmed}` : header;
}

/**
 * Cache em memoria para mensagens individuais (1-a-1) que responde no proprio
 * chat quando o remetente apaga uma mensagem ("Apagar para todos").
 */
export class AntiDeleteGuard {
  private readonly now: () => number;
  private readonly entries = new Map<string, AntiDeleteCacheEntry>();
  private readonly pendingCaptures = new Map<string, Promise<void>>();
  private totalBytes = 0;

  constructor(private readonly options: AntiDeleteGuardOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Valida se o JID e monitorado para anti-delete.
   * Contatos individuais seguem a lista de permitidos/excluidos; grupos sao
   * monitorados por default, exceto quando explicitamente excluidos.
   * Retorna o JID a ser usado como chave de cache ou null se deve ser ignorado.
   */
  shouldMonitor(rawJid: string): string | null {
    if (!this.options.config.antiDeleteEnabled) {
      return null;
    }

    const jid = normalizeIndividualJid(rawJid);
    if (jid) {
      if (
        !isJidMonitored(
          jid,
          {
            allowedJids: this.options.config.antiDeleteAllowedJids,
            excludedJids: this.options.config.antiDeleteExcludedJids,
            allowAll: this.options.config.antiDeleteAllowAll,
          },
          this.options.resolveJid,
        )
      ) {
        return null;
      }

      return jid;
    }

    // Grupos: monitorados por default, a menos que estejam na lista de excluidos.
    if (!isJidGroup(rawJid)) {
      return null;
    }
    if (this.options.config.antiDeleteExcludedJids.has(rawJid)) {
      return null;
    }

    return rawJid;
  }

  /**
   * Notifica o administrador (via callback, ex.: Telegram) quando uma mensagem
   * e apagada em um grupo. Grupos nao recebem reenvio no proprio chat.
   */
  async notifyGroup(jid: string, content: CapturedContent): Promise<void> {
    if (this.options.notifyGroup) {
      await this.options.notifyGroup(jid, content);
    }
  }

  /**
   * Armazena o conteudo de uma mensagem em memoria, respeitando TTL e limites.
   */
  capture(
    rawJid: string,
    messageId: string,
    rawContent: CapturedContent,
    receivedAt = this.now(),
    authorJid?: string,
  ): boolean {
    const jid = this.shouldMonitor(rawJid);
    if (!jid || !messageId) {
      return false;
    }

    const entry = this.buildEntry(jid, messageId, rawContent, receivedAt, authorJid);
    this.storeInMemory(entry, receivedAt);
    return true;
  }

  /**
   * Registra uma captura assincrona (ex.: download de midia) para que um revoke
   * imediato aguarde a conclusao antes de consultar o cache.
   * Usa o storage principal (Redis/Godis) quando disponivel e faz fallback
   * automatico para RAM se estiver offline.
   */
  captureAsync(
    rawJid: string,
    messageId: string,
    loader: () => Promise<CapturedContent | null>,
    receivedAt = this.now(),
    authorJid?: string,
  ): Promise<boolean> {
    const jid = this.shouldMonitor(rawJid);
    if (!jid || !messageId) {
      return Promise.resolve(false);
    }

    const key = makeCacheKey(jid, messageId);
    let captured = false;

    let task: Promise<void> | undefined;
    task = (async () => {
      try {
        const content = await loader();
        if (content) {
          captured = await this.storeEntry(jid, messageId, content, receivedAt, authorJid);
        }
      } catch (error) {
        this.options.logger.warn(
          { jid: maskJid(jid), messageId, err: describeError(error) },
          'Falha ao capturar mensagem para o cache anti-delete.',
        );
      } finally {
        if (this.pendingCaptures.get(key) === task) {
          this.pendingCaptures.delete(key);
        }
      }
    })();

    this.pendingCaptures.set(key, task);
    return task.then(() => captured);
  }

  private buildEntry(
    jid: string,
    messageId: string,
    rawContent: CapturedContent,
    receivedAt: number,
    authorJid?: string,
  ): AntiDeleteCacheEntry {
    const content = enforceMediaLimit(rawContent, this.options.config.antiDeleteMaxMediaBytes);
    const byteSize = estimateContentBytes(content);
    return {
      jid,
      messageId,
      content,
      receivedAt,
      byteSize,
      authorJid,
    };
  }

  private storeInMemory(entry: AntiDeleteCacheEntry, receivedAt: number): void {
    this.prune(receivedAt);

    const key = makeCacheKey(entry.jid, entry.messageId);
    const previous = this.entries.get(key);
    if (previous) {
      this.totalBytes -= previous.byteSize;
      this.entries.delete(key);
    }

    this.entries.set(key, entry);
    this.totalBytes += entry.byteSize;
    this.evictIfNeeded();

    this.options.logger.debug(
      {
        jid: maskJid(entry.jid),
        messageId: entry.messageId,
        kind: entry.content.kind,
        byteSize: entry.byteSize,
        storage: 'memory',
        cacheCount: this.entries.size,
        cacheBytes: this.totalBytes,
      },
      'Mensagem armazenada no cache anti-delete.',
    );
  }

  private async storeEntry(
    jid: string,
    messageId: string,
    rawContent: CapturedContent,
    receivedAt: number,
    authorJid?: string,
  ): Promise<boolean> {
    const entry = this.buildEntry(jid, messageId, rawContent, receivedAt, authorJid);
    const key = makeCacheKey(jid, messageId);

    if (this.options.store) {
      let stored = false;
      try {
        stored = await this.options.store.set(key, entry, this.options.config.antiDeleteTtlMs);
      } catch {
        stored = false;
      }

      if (stored) {
        const previous = this.entries.get(key);
        if (previous) {
          this.entries.delete(key);
          this.totalBytes = Math.max(0, this.totalBytes - previous.byteSize);
        }

        this.options.logger.debug(
          {
            jid: maskJid(jid),
            messageId,
            kind: entry.content.kind,
            byteSize: entry.byteSize,
            storage: 'redis',
          },
          'Mensagem armazenada no cache anti-delete.',
        );
        return true;
      }
    }

    this.storeInMemory(entry, receivedAt);
    return true;
  }

  private async lookupEntry(
    jid: string,
    messageId: string,
    nowMs: number,
  ): Promise<{ matchedKey: string; entry: AntiDeleteCacheEntry; foundInPrimary: boolean } | null> {
    const candidateJids = this.candidateJidsFor(jid);

    // Se a mensagem ainda esta sendo baixada, aguarda antes de consultar o cache.
    for (const candidate of candidateJids) {
      const pending = this.pendingCaptures.get(makeCacheKey(candidate, messageId));
      if (pending) {
        await pending;
      }
    }

    this.prune(nowMs);

    if (this.options.store) {
      for (const candidate of candidateJids) {
        const key = makeCacheKey(candidate, messageId);
        let found: AntiDeleteCacheEntry | null = null;
        try {
          found = await this.options.store.get(key);
        } catch {
          found = null;
        }
        if (found) {
          if (nowMs - found.receivedAt > this.options.config.antiDeleteTtlMs) {
            await this.options.store.delete(key).catch(() => undefined);
            continue;
          }
          return { matchedKey: key, entry: found, foundInPrimary: true };
        }
      }
    }

    for (const candidate of candidateJids) {
      const key = makeCacheKey(candidate, messageId);
      const found = this.entries.get(key);
      if (found) {
        return { matchedKey: key, entry: found, foundInPrimary: false };
      }
    }

    return null;
  }

  /**
   * Consulta uma entrada no cache (RAM ou Redis/Godis) sem remove-la.
   * Util para recursos sob demanda (ex.: transcricao via reacao).
   */
  async getCachedEntry(
    rawJid: string,
    messageId: string,
    nowMs = this.now(),
  ): Promise<AntiDeleteCacheEntry | null> {
    if (!rawJid || !messageId) {
      return null;
    }

    const jid = normalizeIndividualJid(rawJid) ?? (isJidGroup(rawJid) ? rawJid : null);
    if (!jid) {
      return null;
    }

    const found = await this.lookupEntry(jid, messageId, nowMs);
    return found ? found.entry : null;
  }

  /**
   * Trata um evento de edicao de mensagem (MESSAGE_EDIT), recupera o texto
   * original do cache e atualiza o cache com o novo texto.
   */
  async handleEdit(
    rawJid: string,
    editedMessageId: string,
    newText: string,
    nowMs = this.now(),
  ): Promise<boolean> {
    if ((this.options.config.antiEditEnabled ?? true) === false) {
      return false;
    }

    const jid = this.shouldMonitor(rawJid);
    if (!jid || !editedMessageId) {
      return false;
    }

    const cleanedNew = newText.trim();
    if (!cleanedNew) {
      return false;
    }

    const found = await this.lookupEntry(jid, editedMessageId, nowMs);
    if (!found) {
      this.options.logger.debug(
        { jid: maskJid(jid), messageId: editedMessageId },
        'Edicao recebida, mas a mensagem original nao esta no cache.',
      );
      return false;
    }

    const { entry } = found;
    let originalText: string | undefined;
    let updatedContent: CapturedContent | null = null;

    if (entry.content.kind === 'text') {
      originalText = entry.content.text;
      updatedContent = { kind: 'text', text: cleanedNew };
    } else if (
      (entry.content.kind === 'image' ||
        entry.content.kind === 'video' ||
        entry.content.kind === 'document') &&
      entry.content.caption !== undefined
    ) {
      originalText = entry.content.caption;
      updatedContent = { ...entry.content, caption: cleanedNew };
    }

    if (!originalText || originalText.trim() === cleanedNew) {
      return false;
    }

    // Atualiza o cache para capturar futuras edicoes ou eventual exclusao posterior.
    if (updatedContent) {
      await this.storeEntry(entry.jid, entry.messageId, updatedContent, entry.receivedAt, entry.authorJid);
    }

    try {
      if (this.options.notifyEdit) {
        await this.options.notifyEdit(jid, originalText, cleanedNew);
        this.options.logger.info(
          { jid: maskJid(jid), messageId: editedMessageId },
          'Mensagem editada notificada no Telegram.',
        );
      }
      return true;
    } catch (error) {
      this.options.logger.error(
        {
          jid: maskJid(jid),
          messageId: editedMessageId,
          err: describeError(error),
        },
        'Falha ao lidar com mensagem editada.',
      );
      return false;
    }
  }

  /**
   * Trata um evento de revogacao ("Apagar para todos") e responde no proprio
   * chat com o conteudo original recuperado da memoria.
   */
  async handleRevoke(
    rawJid: string,
    revokedMessageId: string,
    nowMs = this.now(),
  ): Promise<boolean> {
    const jid = this.shouldMonitor(rawJid);
    if (!jid || !revokedMessageId) {
      return false;
    }

    const found = await this.lookupEntry(jid, revokedMessageId, nowMs);
    if (!found) {
      this.options.logger.debug(
        { jid: maskJid(jid), messageId: revokedMessageId },
        'Revogacao recebida, mas a mensagem original nao esta no cache.',
      );
      return false;
    }

    const { matchedKey, entry, foundInPrimary } = found;

    if (foundInPrimary && this.options.store) {
      await this.options.store.delete(matchedKey).catch(() => undefined);
    }

    const memEntry = this.entries.get(matchedKey);
    if (memEntry) {
      this.entries.delete(matchedKey);
      this.totalBytes = Math.max(0, this.totalBytes - memEntry.byteSize);
    }

    try {
      // Novo: se for grupo, notifica via callback (ex.: Telegram), nao reenvia no grupo
      if (jid.endsWith('@g.us')) {
        await this.notifyGroup(jid, entry.content);
        this.options.logger.info(
          { jid: maskJid(jid), messageId: revokedMessageId, kind: entry.content.kind },
          'Mensagem apagada em grupo notificada no Telegram.',
        );
      } else {
        // Modo antigo: reenvia normalmente no chat individual
        await this.replayDeletedContent(jid, entry.content);
        this.options.logger.info(
          { jid: maskJid(jid), messageId: revokedMessageId, kind: entry.content.kind },
          'Mensagem apagada reenviada no chat.',
        );
      }
      return true;
    } catch (error) {
      this.options.logger.error(
        {
          jid: maskJid(jid),
          messageId: revokedMessageId,
          kind: entry.content.kind,
          err: describeError(error),
        },
        'Falha ao lidar com mensagem apagada.',
      );
      return false;
    }
  }

  /**
   * Remove entradas expiradas pelo TTL.
   */
  prune(nowMs = this.now()): number {
    const ttlMs = this.options.config.antiDeleteTtlMs;
    let removed = 0;

    for (const [key, entry] of this.entries) {
      if (nowMs - entry.receivedAt > ttlMs) {
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.byteSize);
        removed += 1;
      }
    }

    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.pendingCaptures.clear();
    this.totalBytes = 0;
  }

  stats(): { count: number; bytes: number } {
    return { count: this.entries.size, bytes: this.totalBytes };
  }

  private candidateJidsFor(jid: string): string[] {
    const candidates = [jid];
    const alternate = this.options.resolveJid?.(jid);
    if (alternate && alternate !== jid) {
      const normalizedAlt = normalizeIndividualJid(alternate);
      if (normalizedAlt && normalizedAlt !== jid) {
        candidates.push(normalizedAlt);
      }
    }
    return candidates;
  }

  private evictIfNeeded(): void {
    const maxMessages = this.options.config.antiDeleteMaxMessages;
    const maxBytes = this.options.config.antiDeleteMaxCacheBytes;

    while (
      this.entries.size > maxMessages ||
      (this.totalBytes > maxBytes && this.entries.size > 1)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) {
        break;
      }
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.byteSize);
      }
    }
  }

  private async resolveHeader(itemLabel: string, fallback: string): Promise<string> {
    if (!this.options.messages) {
      return fallback;
    }
    const generated = await this.options.messages.generateDeletedHeader(itemLabel);
    return `🗑️ *${generated.text}*`;
  }

  private async replayDeletedContent(jid: string, content: CapturedContent): Promise<void> {
    const { actions } = this.options;

    switch (content.kind) {
      case 'text': {
        const header = await this.resolveHeader('esta mensagem', '🗑️ *Mensagem apagada:*');
        await actions.sendText(jid, `${header}\n\n${content.text}`);
        return;
      }

      case 'image': {
        const itemLabel = content.viewOnce ? 'esta foto de visualização única' : 'esta imagem';
        const fallback = content.viewOnce
          ? '🗑️ *Foto de visualizacao unica apagada:*'
          : '🗑️ *Imagem apagada:*';
        const header = await this.resolveHeader(itemLabel, fallback);
        if (content.buffer) {
          await actions.sendImage(jid, {
            buffer: content.buffer,
            caption: formatCaption(header, content.caption),
            ...(content.mimetype ? { mimetype: content.mimetype } : {}),
          });
        } else {
          const reason = formatSkipReason(content.skippedReason);
          await actions.sendText(
            jid,
            formatCaption(`${header} (${reason})`, content.caption),
          );
        }
        return;
      }

      case 'video': {
        const itemLabel = content.ptv
          ? 'este recado de vídeo'
          : content.viewOnce
            ? 'este vídeo de visualização única'
            : 'este vídeo';
        const fallback = content.ptv
          ? '🗑️ *Recado de video apagado:*'
          : content.viewOnce
            ? '🗑️ *Video de visualizacao unica apagado:*'
            : '🗑️ *Video apagado:*';
        const header = await this.resolveHeader(itemLabel, fallback);
        if (content.buffer) {
          await actions.sendVideo(jid, {
            buffer: content.buffer,
            caption: formatCaption(header, content.caption),
            ...(content.mimetype ? { mimetype: content.mimetype } : {}),
            ...(content.gifPlayback ? { gifPlayback: true } : {}),
            ...(content.ptv ? { ptv: true } : {}),
          });
        } else {
          const reason = formatSkipReason(content.skippedReason);
          await actions.sendText(
            jid,
            formatCaption(`${header} (${reason})`, content.caption),
          );
        }
        return;
      }

      case 'audio': {
        const itemLabel = content.ptt ? 'esta mensagem de voz' : 'este áudio';
        const fallback = content.ptt
          ? '🗑️ *Mensagem de voz apagada:*'
          : '🗑️ *Audio apagado:*';
        const header = await this.resolveHeader(itemLabel, fallback);
        if (content.buffer) {
          await actions.sendText(jid, header);
          await actions.sendAudio(jid, {
            buffer: content.buffer,
            ...(content.mimetype ? { mimetype: content.mimetype } : {}),
            ...(content.ptt !== undefined ? { ptt: content.ptt } : {}),
            ...(content.seconds !== undefined ? { seconds: content.seconds } : {}),
          });
        } else {
          const reason = formatSkipReason(content.skippedReason);
          await actions.sendText(jid, `${header} (${reason})`);
        }
        return;
      }

      case 'sticker': {
        const header = await this.resolveHeader('esta figurinha', '🗑️ *Figurinha apagada:*');
        if (content.buffer) {
          await actions.sendText(jid, header);
          await actions.sendSticker(jid, {
            buffer: content.buffer,
            ...(content.isAnimated !== undefined ? { isAnimated: content.isAnimated } : {}),
          });
        } else {
          const reason = formatSkipReason(content.skippedReason);
          await actions.sendText(jid, `${header} (${reason})`);
        }
        return;
      }

      case 'document': {
        const itemLabel = content.fileName ? `o documento "${content.fileName}"` : 'este documento';
        const fallback = content.fileName
          ? `🗑️ *Documento apagado:* ${content.fileName}`
          : '🗑️ *Documento apagado:*';
        const header = await this.resolveHeader(itemLabel, fallback);
        if (content.buffer) {
          await actions.sendDocument(jid, {
            buffer: content.buffer,
            mimetype: content.mimetype ?? 'application/octet-stream',
            ...(content.fileName ? { fileName: content.fileName } : {}),
            caption: formatCaption(header, content.caption),
          });
        } else {
          const reason = formatSkipReason(content.skippedReason);
          await actions.sendText(
            jid,
            formatCaption(`${header} (${reason})`, content.caption),
          );
        }
        return;
      }

      case 'location': {
        const itemLabel = content.live ? 'esta localização em tempo real' : 'esta localização';
        const fallback = content.live
          ? '🗑️ *Localizacao em tempo real apagada:*'
          : '🗑️ *Localizacao apagada:*';
        const header = await this.resolveHeader(itemLabel, fallback);
        const lines = [header];
        if (content.name) {
          lines.push(content.name);
        }
        if (content.address) {
          lines.push(content.address);
        }
        if (content.caption) {
          lines.push(content.caption);
        }
        await actions.sendText(jid, lines.join('\n'));
        await actions.sendLocation(jid, {
          latitude: content.latitude,
          longitude: content.longitude,
          ...(content.name ? { name: content.name } : {}),
          ...(content.address ? { address: content.address } : {}),
        });
        return;
      }

      case 'contact': {
        const names = content.contacts
          .map((c) => c.displayName?.trim())
          .filter((name): name is string => Boolean(name));
        const fallback =
          names.length > 0
            ? `🗑️ *Contato apagado:* ${names.join(', ')}`
            : '🗑️ *Contato apagado:*';
        const header = await this.resolveHeader('este contato', fallback);
        await actions.sendText(
          jid,
          names.length > 0 && this.options.messages ? `${header}\n${names.join(', ')}` : header,
        );
        await actions.sendContacts(jid, {
          ...(names[0] ? { displayName: names[0] } : {}),
          contacts: content.contacts,
        });
        return;
      }

      case 'poll': {
        const header = await this.resolveHeader('esta enquete', `🗑️ *Enquete apagada:* ${content.name}`);
        const lines = this.options.messages ? [header, content.name] : [header];
        for (const option of content.options) {
          lines.push(`• ${option}`);
        }
        await actions.sendText(jid, lines.join('\n'));
        return;
      }

      case 'unknown': {
        const header = await this.resolveHeader('esta mensagem', '🗑️ *Mensagem apagada*');
        await actions.sendText(
          jid,
          `${header} (tipo nao suportado: ${content.contentType})`,
        );
        return;
      }
    }
  }
}