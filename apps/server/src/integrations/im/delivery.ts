import type {
  ImConnectionStatus,
  ImDiagnosticEventKind,
  ImSendFailureReason,
  Locale,
} from '@cairn/shared';
import { IM_PLATFORMS, serverText } from '@cairn/shared';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import { externalEffect, imConnection, notification } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  type EffectClaim,
  effectDedupeKey,
  effectRegistry,
  failEffect,
  recordEffect,
  retryEffect,
  runEffectRow,
  waitEffect,
} from '../../runtime/actions/external-effects.js';
import { asSendError } from './errors.js';
import { sanitizeOutbound } from './formatting.js';
import { hasOwnerAccess } from './pairing.js';
import type { ImCardMessageRef, ImEnv, ImLiveSession, ImOutboundMessage } from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

const SEND_ATTEMPTS = 4;
const UNCONFIRMED_QUOTE_CHARS = 60;
const AWAY_NOTICE_WINDOW_MS = 10 * 60 * 1000;

export interface ImSendScope {
  kind: 'step' | 'imConnection';
  id: string;
  stepId?: string;
  claimGeneration?: number;
  dedupe: string;
  slot?: string;
  requestId?: string;
  owned?: string[];
  senderId?: string;
  deliveryId?: string;
  notice?: {
    subject: string;
    type: string;
    notificationId: string;
    snippet: string;
  };
  about?: string;
  defer?: CommitEffects;
}

export interface ImDeliveryDeps {
  db: Db;
  env: ImEnv;
  live: Map<string, ImLiveSession>;
  imOwnedMessageIds: Set<string>;
  queueChains: Map<string, Promise<void>>;
  activeStatusByChat: Map<string, ImCardMessageRef>;
  pendingStatusTimers: Map<string, ReturnType<typeof setTimeout>>;
  connRow(connId: string): ConnectionRow | undefined;
  ownerAllowlist: ReadonlySet<string>;
  imLocale(): Locale;
  recordDiagnostic(
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status?: ImConnectionStatus | null,
  ): void;
  markStatus(connId: string, status: ImConnectionStatus, detail: string | null): void;
}

function sendBackoffMs(attempt: number): number {
  return Math.min(5000 * 2 ** attempt, 30_000);
}

function imSendConnId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const connId = (payload as Record<string, unknown>).connId;
  return typeof connId === 'string' ? connId : null;
}

function imSendNotice(payload: unknown): { notificationId: string } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const notice = (payload as Record<string, unknown>).notice;
  if (typeof notice !== 'object' || notice === null) return null;
  const notificationId = (notice as Record<string, unknown>).notificationId;
  return typeof notificationId === 'string' ? { notificationId } : null;
}

/** The unconfirmed send that this message tells the owner about. */
function imSendAbout(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const about = (payload as Record<string, unknown>).about;
  return typeof about === 'string' ? about : null;
}

function noticeWasRead(db: Db, notice: { notificationId: string }): boolean {
  const row = db
    .select({ readAt: notification.readAt })
    .from(notification)
    .where(eq(notification.id, notice.notificationId))
    .get();
  return row === undefined || row.readAt !== null;
}

function imSendButtons(raw: unknown): { label: string; value: string }[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rows: { label: string; value: string }[][] = [];
  for (const rawRow of raw) {
    if (!Array.isArray(rawRow)) return undefined;
    const row: { label: string; value: string }[] = [];
    for (const rawButton of rawRow) {
      if (typeof rawButton !== 'object' || rawButton === null) return undefined;
      const button = rawButton as Record<string, unknown>;
      if (typeof button.label !== 'string' || typeof button.value !== 'string') return undefined;
      row.push({ label: button.label, value: button.value });
    }
    if (row.length === 0) return undefined;
    rows.push(row);
  }
  return rows.length === 0 ? undefined : rows;
}

function imSendPayload(payload: unknown): { connId: string; message: ImOutboundMessage } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.connId !== 'string' || typeof raw.chatKey !== 'string') return null;
  if (typeof raw.text !== 'string') return null;
  return {
    connId: raw.connId,
    message: {
      chatKey: raw.chatKey,
      text: raw.text,
      ...(typeof raw.replyToMessageId === 'string'
        ? { replyToMessageId: raw.replyToMessageId }
        : {}),
      ...(imSendButtons(raw.buttons) !== undefined ? { buttons: imSendButtons(raw.buttons) } : {}),
    },
  };
}

export function awaySubjectSeen(db: Db, subject: string, type: string, snippet: string): boolean {
  const recent = db
    .select({
      type: sql<string | null>`json_extract(${externalEffect.payload}, '$.notice.type')`,
      snippet: sql<string | null>`json_extract(${externalEffect.payload}, '$.notice.snippet')`,
    })
    .from(externalEffect)
    .where(
      and(
        eq(externalEffect.kind, 'im-send'),
        gte(externalEffect.createdAt, nowMs() - AWAY_NOTICE_WINDOW_MS),
        inArray(externalEffect.state, ['pending', 'sending', 'delivered']),
        sql`json_extract(${externalEffect.payload}, '$.notice.subject') = ${subject}`,
      ),
    )
    .all();
  return recent.some((row) => {
    if (type === 'chief_message') {
      return row.type === type ? (row.snippet ?? '') === snippet : row.type !== 'chief_message';
    }
    return row.type === type && (row.snippet ?? '') === snippet;
  });
}

export function createImDelivery(ctx: ImDeliveryDeps) {
  const cancelPendingStatusTimer = (chatStateKey: string): void => {
    const timer = ctx.pendingStatusTimers.get(chatStateKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      ctx.pendingStatusTimers.delete(chatStateKey);
    }
  };

  const chainChatTask = (connId: string, chatKey: string, task: () => Promise<void>): void => {
    const key = `${connId}\n${chatKey}`;
    const prev = ctx.queueChains.get(key) ?? Promise.resolve();
    const next = prev.then(task).catch(() => {});
    ctx.queueChains.set(key, next);
  };

  const safeReact = async (
    connId: string,
    session: ImLiveSession,
    chatKey: string,
    messageId: string,
    emoji: string,
    action: 'add' | 'remove',
  ): Promise<void> => {
    if (session.react === undefined) return;
    try {
      await session.react(chatKey, messageId, emoji, action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.recordDiagnostic(ctx.connRow(connId), 'react_error', `${action}:${emoji} ${msg}`);
    }
  };

  const safeTyping = async (
    connId: string,
    session: ImLiveSession,
    chatKey: string,
    state: 'start' | 'stop',
  ): Promise<void> => {
    if (session.typing === undefined) return;
    try {
      await session.typing(chatKey, state);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.recordDiagnostic(ctx.connRow(connId), 'typing_error', `${state} ${msg}`);
    }
  };

  const recordSendFailure = (
    connId: string,
    failure: { message: string; reason: ImSendFailureReason | null },
  ): void => {
    ctx.db
      .update(imConnection)
      .set({ lastSendError: failure.message.slice(0, 500), lastSendErrorReason: failure.reason })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const clearSendFailure = (connId: string): void => {
    ctx.db
      .update(imConnection)
      .set({ lastSendError: null, lastSendErrorReason: null })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const noticeRecipientOf = (row: ConnectionRow) =>
    row.pairedSenders.find(
      (candidate): candidate is typeof candidate & { chatKey: string } =>
        candidate.chatKey !== null &&
        candidate.chatKey !== '' &&
        hasOwnerAccess(candidate, candidate.id, ctx.ownerAllowlist),
    );

  const noticeTargets = (teamId: string): { connId: string; chatKey: string }[] =>
    ctx.db
      .select()
      .from(imConnection)
      .where(
        and(
          eq(imConnection.teamId, teamId),
          eq(imConnection.status, 'ready'),
          inArray(imConnection.platform, IM_PLATFORMS),
        ),
      )
      .orderBy(desc(imConnection.updatedAt), asc(imConnection.id))
      .all()
      .flatMap((row) => {
        // WeChat refuses every reply to a sender until they message the bot again, which
        // is what gives the reply its inbound context token. Do not retry that channel
        // for notices; a reconnect or an inbound message from the recipient clears this.
        if (row.lastSendErrorReason === 'wechat-needs-inbound' || !ctx.live.has(row.id)) return [];
        const recipient = noticeRecipientOf(row);
        return recipient === undefined ? [] : [{ connId: row.id, chatKey: recipient.chatKey }];
      });

  const markNoticeSenderReachable = (
    connId: string,
    chat: { key: string; kind: string },
    senderId: string,
  ): void => {
    const row = ctx.connRow(connId);
    if (row === undefined || row.lastSendErrorReason !== 'wechat-needs-inbound') return;
    if (chat.kind !== 'direct') return;
    const recipient = noticeRecipientOf(row);
    if (recipient === undefined || recipient.id !== senderId || recipient.chatKey !== chat.key)
      return;
    clearSendFailure(connId);
  };

  const deliverOnce = async (
    connId: string,
    msg: ImOutboundMessage,
    opts: { allowReplaceStatus?: boolean; claim: EffectClaim },
  ): Promise<'delivered' | 'dropped' | 'permanent' | 'failed' | 'offline' | 'taken'> => {
    const session = ctx.live.get(connId);
    if (session === undefined) return 'offline';
    const safeMsg = sanitizeOutbound(msg);
    const chatStateKey = `${connId}\n${safeMsg.chatKey}`;
    cancelPendingStatusTimer(chatStateKey);
    const statusRef = ctx.activeStatusByChat.get(chatStateKey);
    const hasButtons = safeMsg.buttons !== undefined && safeMsg.buttons.length > 0;
    if (statusRef !== undefined) {
      ctx.activeStatusByChat.delete(chatStateKey);
      if (opts.allowReplaceStatus === true && !hasButtons && session.replaceStatus !== undefined) {
        const replaced = await session.replaceStatus(statusRef, safeMsg).catch(() => false);
        if (replaced) {
          if (ctx.live.get(connId) === session) {
            clearSendFailure(connId);
            ctx.recordDiagnostic(ctx.connRow(connId), 'outbound_ok', 'replaced');
          }
          return 'delivered';
        }
      }
      await session.clearStatus?.(statusRef).catch(() => {});
    }
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
      try {
        await session.send(safeMsg);
        if (ctx.live.get(connId) === session) {
          clearSendFailure(connId);
          ctx.recordDiagnostic(ctx.connRow(connId), 'outbound_ok', 'sent');
        }
        return 'delivered';
      } catch (err) {
        const sendErr = asSendError(err);
        const current = ctx.live.get(connId) === session;
        if (current && sendErr.authExpired) ctx.markStatus(connId, 'expired', sendErr.message);
        if (sendErr.kind === 'drop') {
          if (current)
            ctx.recordDiagnostic(
              ctx.connRow(connId),
              'outbound_error',
              `dropped: ${sendErr.message}`,
            );
          return 'dropped';
        }
        if (sendErr.kind === 'permanent') {
          if (current) {
            recordSendFailure(connId, sendErr);
            ctx.recordDiagnostic(
              ctx.connRow(connId),
              'outbound_error',
              `permanent: ${sendErr.message}`,
            );
          }
          return 'permanent';
        }
        if (!current) return 'offline';
        if (attempt === SEND_ATTEMPTS - 1) {
          recordSendFailure(connId, sendErr);
          ctx.recordDiagnostic(ctx.connRow(connId), 'outbound_error', `failed: ${sendErr.message}`);
          return 'failed';
        }
        const waitMs = sendErr.retryAfterMs ?? sendBackoffMs(attempt);
        if (!(await opts.claim.pause(waitMs, sendErr.message, ctx.env.sleep))) return 'taken';
        if (ctx.live.get(connId) !== session) return 'offline';
      }
    }
    return 'failed';
  };

  effectRegistry.set('im-send', {
    policy: 'unsafe',
    scopeGone: (_db, effectRow) => {
      const connId = imSendConnId(effectRow.payload);
      return connId === null || ctx.connRow(connId) === undefined;
    },
    onInterrupted: (effectRow, db) => {
      const msg = imSendPayload(effectRow.payload);
      if (msg === null || imSendAbout(effectRow.payload) !== null) return;
      const notice = imSendNotice(effectRow.payload);
      if (notice !== null && noticeWasRead(db, notice)) return;
      ctx.recordDiagnostic(
        ctx.connRow(msg.connId),
        'outbound_error',
        'unconfirmed: the server stopped while sending',
      );
      const text =
        msg.message.text.length > UNCONFIRMED_QUOTE_CHARS
          ? `${msg.message.text.slice(0, UNCONFIRMED_QUOTE_CHARS)}…`
          : msg.message.text;
      enqueueSend(
        msg.connId,
        {
          chatKey: msg.message.chatKey,
          text: serverText(ctx.imLocale(), 'im_send_unconfirmed', { text }),
        },
        {
          kind: 'imConnection',
          id: msg.connId,
          dedupe: `unconfirmed:${effectRow.id}`,
          about: effectRow.id,
        },
      );
    },
    send: async (effectRow, db, claim) => {
      const msg = imSendPayload(effectRow.payload);
      if (msg === null) throw failEffect('im-send payload is malformed');
      const notice = imSendNotice(effectRow.payload);
      const noticeStillUnread = () => notice !== null && !noticeWasRead(db, notice);
      if (notice !== null && !noticeStillUnread()) return { skipped: 'seen' };
      const outcome = await deliverOnce(msg.connId, msg.message, {
        allowReplaceStatus: effectRow.stepId !== null,
        claim,
      });
      if (outcome === 'taken') throw waitEffect('another sender took over');
      if (outcome === 'delivered') return { sent: true };
      if (notice !== null && noticeStillUnread()) {
        const teamId = ctx.connRow(msg.connId)?.teamId;
        if (teamId !== undefined) {
          for (const target of noticeTargets(teamId)) {
            if (target.connId === msg.connId) continue;
            const next = await deliverOnce(
              target.connId,
              { ...msg.message, chatKey: target.chatKey },
              { claim },
            );
            if (next === 'taken') throw waitEffect('another sender took over');
            if (next === 'delivered') {
              db.update(notification)
                .set({ deliveryTarget: `im:${target.connId}` })
                .where(eq(notification.id, notice.notificationId))
                .run();
              return { sent: true, connectionId: target.connId };
            }
          }
        }
      }
      if (outcome === 'offline') throw waitEffect('im session offline');
      if (outcome === 'permanent' || outcome === 'dropped')
        throw failEffect(`im send refused (${outcome})`);
      throw retryEffect('im send attempts exhausted');
    },
  });

  const enqueueSend = (connId: string, rawMsg: ImOutboundMessage, scope?: ImSendScope): void => {
    const msg = sanitizeOutbound(rawMsg);
    const conn = ctx.connRow(connId);
    if (conn === undefined) return;
    const { row } = recordEffect(ctx.db, {
      teamId: conn.teamId,
      scopeKind: scope?.kind ?? 'imConnection',
      scopeId: scope?.id ?? connId,
      stepId: scope?.stepId,
      claimGeneration: scope?.claimGeneration,
      kind: 'im-send',
      dedupeKey: effectDedupeKey(
        'im-send',
        connId,
        msg.chatKey,
        scope?.dedupe ?? '',
        ...(scope?.slot !== undefined
          ? [scope.slot]
          : [msg.text, msg.replyToMessageId ?? '', JSON.stringify(msg.buttons ?? null)]),
      ),
      payload: {
        connId,
        chatKey: msg.chatKey,
        text: msg.text,
        replyToMessageId: msg.replyToMessageId ?? null,
        buttons: msg.buttons ?? null,
        requestId: scope?.requestId ?? null,
        owned: scope?.owned ?? null,
        originSenderId: scope?.senderId ?? null,
        deliveryId: scope?.deliveryId ?? null,
        notice: scope?.notice ?? null,
        ...(scope?.about !== undefined ? { about: scope.about } : {}),
      },
    });
    if (row.state !== 'pending') return;
    const dispatch = () => {
      chainChatTask(connId, msg.chatKey, async () => {
        await runEffectRow(ctx.db, effectRegistry, row.id);
      });
    };
    if (scope?.defer !== undefined) runAfterCommit(scope.defer, 'imAwaySend', dispatch);
    else dispatch();
  };

  const sendToOrigin = (
    origin: { connId: string; chatKey: string; senderId: string },
    text: string,
    stepRef: { id: string; claimedAt?: number | null },
    card?: { requestId: string; buttons: { label: string; value: string }[][]; owned: string[] },
  ): void => {
    const trimmed = text.trim();
    if (trimmed === '') return;
    enqueueSend(
      origin.connId,
      {
        chatKey: origin.chatKey,
        text: trimmed,
        ...(card !== undefined ? { buttons: card.buttons } : {}),
      },
      {
        kind: 'step',
        id: stepRef.id,
        stepId: stepRef.id,
        ...(stepRef.claimedAt !== null && stepRef.claimedAt !== undefined
          ? { claimGeneration: stepRef.claimedAt }
          : {}),
        dedupe: `${stepRef.id}:${card?.requestId ?? ''}`,
        ...(card !== undefined
          ? { requestId: card.requestId, owned: card.owned, senderId: origin.senderId }
          : {}),
      },
    );
    for (const id of card?.owned ?? []) ctx.imOwnedMessageIds.add(id);
  };

  return {
    cancelPendingStatusTimer,
    chainChatTask,
    safeReact,
    safeTyping,
    clearSendFailure,
    deliverOnce,
    enqueueSend,
    sendToOrigin,
    noticeTargets,
    markNoticeSenderReachable,
  };
}
