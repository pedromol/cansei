import type { Logger } from 'pino';
import { type AppConfig, normalizeIndividualJid } from './config.js';
import type { GeneratedMessage } from './llm.js';

export interface IncomingCallEvent {
  id: string;
  from: string;
  status: string;
  isVideo?: boolean;
  isGroup?: boolean;
  offline?: boolean;
}

export interface CallGuardActions {
  rejectCall(callId: string, callFrom: string): Promise<void>;
  sendText(jid: string, text: string): Promise<void>;
  notifyRejected?(info: { jid: string; isVideo: boolean; replySent: boolean }): Promise<void>;
}

export interface CallMessageGenerator {
  generateCallRejection(isVideo?: boolean): Promise<GeneratedMessage>;
}

export type CallGuardConfig = Pick<
  AppConfig,
  'callRejectEnabled' | 'callRejectExcludedJids' | 'callRejectCooldownMs'
>;

export interface CallGuardOptions {
  config: CallGuardConfig;
  actions: CallGuardActions;
  messages: CallMessageGenerator;
  logger: Logger;
  resolveJid?: (jid: string) => string | undefined;
  now?: () => number;
}

const MAX_SEEN_CALL_IDS = 500;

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

export class CallGuard {
  private readonly now: () => number;
  private readonly seenCallIds = new Set<string>();
  private readonly lastReplyAt = new Map<string, number>();

  constructor(private readonly options: CallGuardOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  shouldReject(rawJid: string): string | null {
    if (!this.options.config.callRejectEnabled) {
      return null;
    }

    const normalized = normalizeIndividualJid(rawJid);
    if (!normalized) {
      return null;
    }

    const alternate = this.options.resolveJid?.(normalized);
    const normalizedAlt = alternate ? normalizeIndividualJid(alternate) : null;

    if (
      this.options.config.callRejectExcludedJids.has(normalized) ||
      (normalizedAlt !== null && this.options.config.callRejectExcludedJids.has(normalizedAlt))
    ) {
      return null;
    }

    return normalized;
  }

  async handleCall(event: IncomingCallEvent): Promise<boolean> {
    if (event.status !== 'offer' || event.offline || event.isGroup) {
      return false;
    }

    if (!event.id || !event.from) {
      return false;
    }

    const jid = this.shouldReject(event.from);
    if (!jid) {
      return false;
    }

    if (this.seenCallIds.has(event.id)) {
      return false;
    }
    this.trackSeen(event.id);

    const isVideo = Boolean(event.isVideo);
    const maskedJid = maskJid(jid);

    try {
      await this.options.actions.rejectCall(event.id, event.from);
    } catch (error) {
      this.options.logger.warn(
        { jid: maskedJid, callId: event.id, isVideo, err: describeError(error) },
        'Falha ao recusar ligacao automaticamente.',
      );
      return false;
    }

    let replySent = false;
    const nowMs = this.now();
    const cooldownKey = this.canonicalKey(jid);
    const prevReply = this.lastReplyAt.get(cooldownKey) ?? 0;
    const inCooldown =
      this.options.config.callRejectCooldownMs > 0 &&
      nowMs - prevReply < this.options.config.callRejectCooldownMs;

    if (!inCooldown) {
      this.lastReplyAt.set(cooldownKey, nowMs);
      try {
        const generated = await this.options.messages.generateCallRejection(isVideo);
        await this.options.actions.sendText(event.from, generated.text);
        replySent = true;
        this.options.logger.info(
          { jid: maskedJid, callId: event.id, isVideo, source: generated.source },
          'Ligacao recusada e resposta automatica enviada.',
        );
      } catch (error) {
        this.options.logger.warn(
          { jid: maskedJid, callId: event.id, err: describeError(error) },
          'Ligacao recusada, mas falhou o envio da resposta automatica.',
        );
      }
    } else {
      this.options.logger.info(
        { jid: maskedJid, callId: event.id, isVideo },
        'Ligacao recusada (resposta em cooldown para evitar spam).',
      );
    }

    if (this.options.actions.notifyRejected) {
      try {
        await this.options.actions.notifyRejected({ jid: event.from, isVideo, replySent });
      } catch (error) {
        this.options.logger.debug(
          { jid: maskedJid, callId: event.id, err: describeError(error) },
          'Falha ao notificar ligacao recusada no Telegram.',
        );
      }
    }

    return true;
  }

  private canonicalKey(jid: string): string {
    const alt = this.options.resolveJid?.(jid);
    const normalizedAlt = alt ? normalizeIndividualJid(alt) : null;
    if (normalizedAlt && normalizedAlt.endsWith('@s.whatsapp.net')) {
      return normalizedAlt;
    }
    return jid;
  }

  private trackSeen(id: string): void {
    this.seenCallIds.add(id);
    if (this.seenCallIds.size > MAX_SEEN_CALL_IDS) {
      const oldest = this.seenCallIds.values().next().value;
      if (oldest !== undefined) {
        this.seenCallIds.delete(oldest);
      }
    }
  }
}
