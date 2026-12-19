import type {
  ImConnectionRecord,
  ImConnectionStatus,
  ImDiagnosticEvent,
  ImDiagnosticEventKind,
  ImPairedSender,
  ImPairingRequestRecord,
  ImPlatform,
  ImWechatLoginPoll,
  ImWechatLoginStart,
} from '@cairn/shared';
import { IM_PLATFORMS, redactPostText, serverText } from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  externalEffect,
  imConnection,
  imPairingRequest,
  imSeenInbound,
  imTurnOrigin,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { isStrictNoop } from '../../lib/noop.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { cancelPendingEffects, drainEffects, effectRegistry } from '../actions/external-effects.js';
import { readQuestion } from '../coordinator/coordinator-question-store.js';
import type { ChiefDeps } from '../coordinator/service.js';
import type { OarWorkerDispatchDeps } from '../oar/oar-worker-dispatch.js';
import { createImCardHandler, findPendingCardChoice } from './cards.js';
import { awaySubjectSeen, createImDelivery } from './delivery.js';
import { questionCard, storeInboundFile } from './formatting.js';
import {
  generatePairingCode,
  hasOwnerAccess,
  isAllowlistedSender,
  isPairingExpired,
  isValidPairingCode,
  PAIRING_MAX_PENDING,
  parseOwnerAllowlist,
} from './pairing.js';
import { createImRouting } from './routing.js';
import type { ImAwayNoticeInput, ImRuntimeHooks, ImStepRow } from './runtime.js';
import type {
  ImAdapter,
  ImCardMessageRef,
  ImEnv,
  ImInboundAction,
  ImInboundMessage,
  ImLiveSession,
} from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;
type LiveSession = ImLiveSession;

export interface ImServiceDeps extends ChiefDeps {
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  box: Pick<KeySecretBox, 'seal' | 'open'>;
  env: ImEnv;
  adapters: Partial<Record<ImPlatform, ImAdapter>>;
  attachmentsDir: string;
  reposDir: string;
  ownerAllowlist?: string;
  publicUrl?: string;
  statusCardDelayMs?: number;
}

export interface ImService {
  runtime: ImRuntimeHooks;
  listConnections(teamId: string): ImConnectionRecord[];
  createConnection(
    teamId: string,
    platform: ImPlatform,
    fields: Record<string, string>,
    opts?: { pairedSenders?: ImPairedSender[] },
  ): Promise<ImConnectionRecord>;
  startWechatLogin(): Promise<ImWechatLoginStart>;
  pollWechatLogin(teamId: string, loginId: string): Promise<ImWechatLoginPoll>;
  deleteConnection(teamId: string, connId: string): Promise<{ ok: true }>;
  reconnectConnection(teamId: string, connId: string): Promise<ImConnectionRecord>;
  listPairingRequests(teamId: string): ImPairingRequestRecord[];
  listDiagnostics(teamId: string, opts?: { connId?: string; limit?: number }): ImDiagnosticEvent[];
  decidePairingRequest(
    teamId: string,
    requestId: string,
    decision: 'approved' | 'rejected',
  ): Promise<ImPairingRequestRecord>;
  approvePairingCode(teamId: string, code: string): Promise<ImPairingRequestRecord>;
  resume(): Promise<void>;
  shutdown(): Promise<void>;
}

const isSupportedPlatform = (platform: string): platform is ImPlatform =>
  (IM_PLATFORMS as readonly string[]).includes(platform);

const IM_DIAGNOSTICS_MAX_EVENTS = 50;
const IM_STATUS_CARD_DELAY_MS = 5_000;

function sessionOffset(session: LiveSession): string | number | null {
  return typeof session.offset === 'function' ? session.offset() : null;
}

export function createImService(deps: ImServiceDeps): ImService {
  const imLocale = () => deps.user.locale ?? 'zh';
  const live = new Map<string, LiveSession>();
  const mixed = new Set<string>();
  const imOwnedMessageIds = new Set<string>();
  const queueChains = new Map<string, Promise<void>>();
  const activeStatusByChat = new Map<string, ImCardMessageRef>();
  const pendingStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const ownerAllowlist = parseOwnerAllowlist(
    deps.ownerAllowlist ?? process.env.CAIRN_IM_OWNER_ALLOWLIST,
  );
  const statusCardDelayMs = deps.statusCardDelayMs ?? IM_STATUS_CARD_DELAY_MS;
  const diagnosticsByTeam = new Map<string, ImDiagnosticEvent[]>();
  const stepInboundRefs = new Map<
    string,
    { connId: string; chatKey: string; messageId: string }[]
  >();

  const recordDiagnostic = (
    row: Pick<ConnectionRow, 'id' | 'teamId' | 'platform'> | undefined,
    kind: ImDiagnosticEventKind,
    detail: string | null,
    status: ImConnectionStatus | null = null,
  ): void => {
    if (row === undefined || !isSupportedPlatform(row.platform)) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    const list = diagnosticsByTeam.get(row.teamId) ?? [];
    list.push({
      id: newRecordId(),
      teamId: row.teamId,
      connId: row.id,
      platform: row.platform,
      kind,
      status,
      detail: trimmed,
      at: nowMs(),
    });
    if (list.length > IM_DIAGNOSTICS_MAX_EVENTS) {
      list.splice(0, list.length - IM_DIAGNOSTICS_MAX_EVENTS);
    }
    diagnosticsByTeam.set(row.teamId, list);
  };

  const connRow = (connId: string): ConnectionRow | undefined =>
    deps.db.select().from(imConnection).where(eq(imConnection.id, connId)).get();

  const pairedSenderOf = (row: ConnectionRow, senderId: string) =>
    row.pairedSenders.find((sender) => sender.id === senderId);
  const persistAllowlistedOwnerSender = (row: ConnectionRow, msg: ImInboundMessage): void => {
    if (msg.chat.kind !== 'direct' || !isAllowlistedSender(msg.sender.id, ownerAllowlist)) return;
    const existing = pairedSenderOf(row, msg.sender.id);
    if (existing !== undefined && existing.chatKey === msg.chat.key) return;
    const now = nowMs();
    const pairedSenders =
      existing === undefined
        ? [
            ...row.pairedSenders,
            { id: msg.sender.id, name: msg.sender.name, chatKey: msg.chat.key, addedAt: now },
          ]
        : row.pairedSenders.map((sender) =>
            sender.id === msg.sender.id
              ? { ...sender, name: msg.sender.name, chatKey: msg.chat.key }
              : sender,
          );
    deps.db
      .update(imConnection)
      .set({ pairedSenders, updatedAt: now })
      .where(eq(imConnection.id, row.id))
      .run();
  };
  const knownSender = (row: ConnectionRow, senderId: string): boolean =>
    pairedSenderOf(row, senderId) !== undefined || isAllowlistedSender(senderId, ownerAllowlist);
  const ownerAccessFor = (row: ConnectionRow, senderId: string): boolean =>
    hasOwnerAccess(pairedSenderOf(row, senderId), senderId, ownerAllowlist);

  const requireConn = (teamId: string, connId: string): ConnectionRow => {
    const row = connRow(connId);
    if (row === undefined || row.teamId !== teamId) {
      throw new HttpError(404, `im connection ${connId}`);
    }
    return row;
  };

  const wechatLoginAdapter = (): Required<Pick<ImAdapter, 'loginStart' | 'loginWait'>> => {
    const adapter = deps.adapters.wechat;
    if (adapter?.loginStart === undefined || adapter.loginWait === undefined) {
      throw new HttpError(400, 'wechat qr login is not available');
    }
    return {
      loginStart: adapter.loginStart.bind(adapter),
      loginWait: adapter.loginWait.bind(adapter),
    };
  };

  const recordOf = (row: ConnectionRow): ImConnectionRecord => ({
    id: row.id,
    platform: row.platform,
    accountLabel: row.accountLabel,
    status: row.status,
    statusDetail: row.statusDetail,
    pairedSenders: row.pairedSenders,
    lastSendError: row.lastSendError,
    lastSendErrorReason: row.lastSendErrorReason,
    createdAt: row.createdAt,
  });

  const markStatus = (connId: string, status: ImConnectionStatus, detail: string | null): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    const trimmed = detail === null ? null : redactPostText(detail).slice(0, 500);
    if (row.status === status && row.statusDetail === trimmed) return;
    deps.db
      .update(imConnection)
      .set({ status, statusDetail: trimmed, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    recordDiagnostic(row, 'status', trimmed, status);
  };

  const delivery = createImDelivery({
    db: deps.db,
    env: deps.env,
    live,
    imOwnedMessageIds,
    queueChains,
    activeStatusByChat,
    pendingStatusTimers,
    connRow,
    ownerAllowlist,
    recordDiagnostic,
    markStatus,
  });

  const routing = createImRouting({
    deps,
    imLocale,
    publicUrl: deps.publicUrl,
    statusCardDelayMs,
    live,
    mixed,
    imOwnedMessageIds,
    stepInboundRefs,
    activeStatusByChat,
    pendingStatusTimers,
    cancelPendingStatusTimer: delivery.cancelPendingStatusTimer,
    chainChatTask: delivery.chainChatTask,
    safeReact: delivery.safeReact,
    safeTyping: delivery.safeTyping,
    enqueueSend: delivery.enqueueSend,
    sendToOrigin: delivery.sendToOrigin,
  });

  const answerCard = createImCardHandler({
    deps,
    imLocale,
    live,
    enqueueSend: delivery.enqueueSend,
    attachOrigin: routing.attachOrigin,
    hasOwnerAccess: ownerAccessFor,
  });

  const openFields = (row: ConnectionRow): Record<string, string> => {
    const parsed = JSON.parse(deps.box.open(row.secretCipher)) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  };

  const savePollOffset = (connId: string, offset: string | number): string | null => {
    const row = connRow(connId);
    if (row === undefined) return null;
    const value = String(offset);
    if (row.pollOffset === value) return value;
    deps.db
      .update(imConnection)
      .set({ pollOffset: value, updatedAt: nowMs() })
      .where(eq(imConnection.id, connId))
      .run();
    return value;
  };

  const persistPollOffset = (connId: string, row: ConnectionRow): void => {
    const session = live.get(connId);
    if (session === undefined) return;
    const offset = sessionOffset(session);
    if (offset === null) return;
    const saved = savePollOffset(connId, offset);
    if (saved !== null) row.pollOffset = saved;
  };

  const saveSecretField = (connId: string, key: string, value: string): void => {
    const row = connRow(connId);
    if (row === undefined) return;
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      return;
    }
    if (fields[key] === value) return;
    deps.db
      .update(imConnection)
      .set({
        secretCipher: deps.box.seal(JSON.stringify({ ...fields, [key]: value })),
        updatedAt: nowMs(),
      })
      .where(eq(imConnection.id, connId))
      .run();
  };

  const rememberInbound = (connId: string, messageId: string): boolean => {
    const res = deps.db
      .insert(imSeenInbound)
      .values({ connId, messageId, createdAt: nowMs() })
      .onConflictDoNothing()
      .run();
    if (res.changes === 0) return false;
    const cutoff = deps.db
      .select({ createdAt: imSeenInbound.createdAt })
      .from(imSeenInbound)
      .where(eq(imSeenInbound.connId, connId))
      .orderBy(desc(imSeenInbound.createdAt), desc(imSeenInbound.messageId))
      .limit(1)
      .offset(500)
      .get();
    if (cutoff !== undefined) {
      deps.db
        .delete(imSeenInbound)
        .where(
          and(
            eq(imSeenInbound.connId, connId),
            sql`${imSeenInbound.createdAt} < ${cutoff.createdAt}`,
          ),
        )
        .run();
    }
    return true;
  };

  const hasPendingRoom = (row: ConnectionRow, now: number): boolean => {
    const activePendingCount = deps.db
      .select({ requestedAt: imPairingRequest.requestedAt })
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.status, 'pending')))
      .all()
      .filter((entry) => !isPairingExpired(entry.requestedAt, now)).length;
    if (activePendingCount >= PAIRING_MAX_PENDING) {
      recordDiagnostic(row, 'inbound', 'pairing_limit_reached');
      return false;
    }
    return true;
  };

  const recordPairingRequest = (row: ConnectionRow, msg: ImInboundMessage): void => {
    const now = nowMs();
    const existing = deps.db
      .select()
      .from(imPairingRequest)
      .where(and(eq(imPairingRequest.connId, row.id), eq(imPairingRequest.senderId, msg.sender.id)))
      .get();
    if (existing !== undefined) {
      if (existing.status === 'pending' && !isPairingExpired(existing.requestedAt, now)) {
        deps.db
          .update(imPairingRequest)
          .set({
            senderName: msg.sender.name,
            chatKey: msg.chat.key,
            updatedAt: now,
          })
          .where(eq(imPairingRequest.id, existing.id))
          .run();
        return;
      }
      if (existing.status === 'rejected') {
        return;
      }
      // Expired or previously approved request: issue a fresh 8-char code and
      // reset the TTL, but only while another pending slot is free.
      if (!hasPendingRoom(row, now)) return;
      const code = generatePairingCode();
      deps.db
        .update(imPairingRequest)
        .set({
          senderName: msg.sender.name,
          chatKey: msg.chat.key,
          status: 'pending',
          codeHash: hashCredential(code),
          requestedAt: now,
          decidedAt: null,
          updatedAt: now,
        })
        .where(eq(imPairingRequest.id, existing.id))
        .run();
      delivery.enqueueSend(
        row.id,
        {
          chatKey: msg.chat.key,
          text: `${serverText(imLocale(), 'im_pairing_requested')} (${code})`,
          replyToMessageId: msg.messageId,
        },
        { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}:${now}` },
      );
      return;
    }
    if (!hasPendingRoom(row, now)) return;
    const requestId = newRecordId();
    const code = generatePairingCode();
    deps.db
      .insert(imPairingRequest)
      .values({
        id: requestId,
        connId: row.id,
        senderId: msg.sender.id,
        senderName: msg.sender.name,
        chatKey: msg.chat.key,
        status: 'pending',
        codeHash: hashCredential(code),
        requestedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    delivery.enqueueSend(
      row.id,
      {
        chatKey: msg.chat.key,
        text: `${serverText(imLocale(), 'im_pairing_requested')} (${code})`,
        replyToMessageId: msg.messageId,
      },
      { kind: 'imConnection', id: row.id, dedupe: `pairing:${msg.sender.id}` },
    );
  };

  const onMessage = (connId: string, msg: ImInboundMessage): void => {
    const session = live.get(connId);
    const row = connRow(connId);
    if (session === undefined || row === undefined) return;
    persistPollOffset(connId, row);
    persistAllowlistedOwnerSender(row, msg);
    if (!rememberInbound(connId, msg.messageId)) return;
    const paired = knownSender(row, msg.sender.id);
    if (paired) delivery.markNoticeSenderReachable(connId, msg.chat, msg.sender.id);
    recordDiagnostic(
      row,
      'inbound',
      `kind=${msg.chat.kind} paired=${paired ? 'yes' : 'no'} files=${msg.images.length + msg.files.length}`,
    );
    if (!paired) {
      recordPairingRequest(row, msg);
      return;
    }
    const ownerAccess = ownerAccessFor(row, msg.sender.id);
    if (msg.images.length === 0 && msg.files.length === 0 && msg.text.trim() !== '') {
      const cardChoice = findPendingCardChoice(deps.db, connId, msg.chat.key, msg.text);
      if (cardChoice !== null) {
        answerCard(connId, row, {
          chat: msg.chat,
          sender: msg.sender,
          value: `imcb:${cardChoice.requestId}:${cardChoice.optionIndex}`,
          messageId: msg.messageId,
        });
        return;
      }
      if (/^(stop|cancel)$/i.test(msg.text.trim())) {
        if (!ownerAccess) {
          delivery.enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: serverText(imLocale(), 'im_owner_access_required'),
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        routing.handleStopCommand(connId, row, msg);
        return;
      }
      const directMatch =
        /^\/to\s+#?(\d+)\s+([\s\S]+)$/i.exec(msg.text.trim()) ??
        /^#(\d+)\s+([\s\S]+)$/.exec(msg.text.trim());
      if (directMatch !== null) {
        if (!ownerAccess) {
          delivery.enqueueSend(
            connId,
            {
              chatKey: msg.chat.key,
              text: serverText(imLocale(), 'im_owner_access_required'),
              replyToMessageId: msg.messageId,
            },
            { kind: 'imConnection', id: connId, dedupe: `admin-denied:${msg.messageId}` },
          );
          return;
        }
        const seqNum = Number(directMatch[1]);
        const directContent = (directMatch[2] ?? '').trim();
        if (routing.handleDirectTaskCommand(connId, row, msg, seqNum, directContent)) {
          return;
        }
      }
    }
    const stored: { id: string; name: string; key: string }[] = [];
    let dropped = 0;
    for (const [index, file] of [...msg.images, ...msg.files].entries()) {
      if (file.dataBase64 === null) {
        dropped += 1;
        continue;
      }
      try {
        stored.push(
          storeInboundFile(deps.db, deps.attachmentsDir, row.teamId, connId, file, index),
        );
      } catch {
        dropped += 1;
      }
    }
    routing.coalesceOrEnqueueInbound(connId, row, msg, stored, dropped);
  };

  const onAction = (connId: string, action: ImInboundAction): void => {
    const session = live.get(connId);
    const row = connRow(connId);
    if (session === undefined || row === undefined) return;
    persistPollOffset(connId, row);
    if (!rememberInbound(connId, action.messageId)) return;
    const paired = knownSender(row, action.sender.id);
    recordDiagnostic(row, 'action', `kind=${action.chat.kind} paired=${paired ? 'yes' : 'no'}`);
    if (!paired) return;
    answerCard(connId, row, action);
  };

  const onStatus = (connId: string, status: ImConnectionStatus, detail?: string): void => {
    markStatus(connId, status, detail ?? null);
  };

  const startConnection = async (connId: string): Promise<void> => {
    const row = connRow(connId);
    if (row === undefined) return;
    const adapter = deps.adapters[row.platform];
    if (adapter === undefined) {
      markStatus(connId, 'error', `no adapter for platform ${row.platform}`);
      return;
    }
    let fields: Record<string, string>;
    try {
      fields = openFields(row);
    } catch {
      markStatus(connId, 'error', 'stored credentials could not be opened');
      return;
    }
    if (row.pollOffset !== null && row.pollOffset !== '') {
      fields = { ...fields, pollOffset: row.pollOffset };
    }
    let session: LiveSession;
    try {
      session = await adapter.connect(
        fields,
        {
          onMessage: (msg) => onMessage(connId, msg),
          onAction: (action) => onAction(connId, action),
          onStatus: (status, detail) => onStatus(connId, status, detail),
          onOffset: (offset) => {
            savePollOffset(connId, offset);
          },
          onSecretField: (key, value) => saveSecretField(connId, key, value),
        },
        deps.env,
        { connId, locale: imLocale() },
      );
    } catch (err) {
      const fresh = connRow(connId);
      if (fresh !== undefined && fresh.status !== 'expired' && fresh.status !== 'error') {
        markStatus(connId, 'error', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const fresh = connRow(connId);
    if (fresh === undefined || live.get(connId) !== undefined) {
      await session.stop().catch(() => {});
      return;
    }
    live.set(connId, session);
    void drainEffects(deps.db, effectRegistry).catch(() => {});
  };

  const service: ImService = {
    runtime: {
      notice(
        threadId: string,
        text: string,
        card?: { requestId: string },
        opts?: { final?: boolean; isDirectUserTurn?: boolean },
      ): void {
        if (card === undefined && isStrictNoop(text, { isDirectUserTurn: opts?.isDirectUserTurn }))
          return;
        const content = card === undefined ? null : readQuestion(deps.db, threadId, card.requestId);
        const outbound =
          card !== undefined && content?.status === 'pending'
            ? questionCard(card.requestId, content.questions)
            : undefined;
        const cardSend =
          outbound === undefined || content === null
            ? undefined
            : { ...outbound, owned: [outbound.requestId, ...(content.askedFor ?? [])] };
        for (const { row, origin } of routing.noticeOrigins(threadId)) {
          if (cardSend === undefined && opts?.final === true && routing.stepAlreadySentToIm(row.id))
            continue;
          delivery.sendToOrigin(origin, cardSend?.text ?? text, row, cardSend);
        }
      },

      turnFinished(stepRow: ImStepRow): void {
        routing.turnFinished(stepRow);
      },

      hasActiveOrigin(threadId: string): boolean {
        return routing.noticeOrigins(threadId).length > 0;
      },

      sendAwayNotice(input: ImAwayNoticeInput): { sent: boolean; connectionId?: string } {
        if (input.question === undefined && isStrictNoop(input.body)) {
          return { sent: false };
        }
        const [target] = delivery.noticeTargets(input.teamId);
        if (target === undefined) return { sent: false };
        const subject =
          input.subjectId === undefined ? `thread:${input.entityId}` : `todo:${input.subjectId}`;
        if (
          input.question === undefined &&
          awaySubjectSeen(deps.db, subject, input.type, input.body)
        ) {
          return { sent: true, connectionId: target.connId };
        }
        const card =
          input.question === undefined
            ? undefined
            : questionCard(input.question.requestId, input.question.questions);
        const body = card?.text ?? input.body;
        const text = body.trim() === '' ? input.title : `${input.title}\n${body}`;
        const dedupe =
          input.question === undefined
            ? `notify-away:${input.deliveryId}`
            : `card:${input.entityId}:${input.question.requestId}`;
        delivery.enqueueSend(
          target.connId,
          {
            chatKey: target.chatKey,
            text,
            ...(card !== undefined ? { buttons: card.buttons } : {}),
          },
          {
            kind: 'imConnection',
            id: target.connId,
            dedupe,
            slot: dedupe,
            deliveryId: input.deliveryId,
            notice: {
              subject,
              type: input.type,
              notificationId: input.notificationId,
              snippet: input.body,
            },
            ...(input.question !== undefined
              ? { requestId: input.question.requestId, owned: input.question.owned }
              : {}),
            defer: input.effects,
          },
        );
        return { sent: true, connectionId: target.connId };
      },
    },

    listConnections(teamId: string): ImConnectionRecord[] {
      return deps.db
        .select()
        .from(imConnection)
        .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
        .orderBy(desc(imConnection.createdAt))
        .all()
        .map(recordOf);
    },

    async createConnection(
      teamId: string,
      platform: ImPlatform,
      fields: Record<string, string>,
      opts?: { pairedSenders?: ImPairedSender[] },
    ): Promise<ImConnectionRecord> {
      const adapter = deps.adapters[platform];
      if (adapter === undefined) {
        throw new HttpError(400, `im platform ${platform} is not available yet`);
      }
      const checked = await adapter.check(fields, { teamId });
      if (!checked.ok) throw new HttpError(400, checked.reason);
      const now = nowMs();
      const id = newRecordId();
      deps.db
        .insert(imConnection)
        .values({
          id,
          teamId,
          userId: deps.user.id,
          platform,
          accountLabel: checked.accountLabel,
          secretCipher: deps.box.seal(JSON.stringify(fields)),
          pairedSenders: opts?.pairedSenders ?? [],
          status: 'connecting',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      await startConnection(id);
      const row = connRow(id);
      if (row === undefined) throw new HttpError(500, 'im connection vanished');
      return recordOf(row);
    },

    async startWechatLogin(): Promise<ImWechatLoginStart> {
      return wechatLoginAdapter().loginStart(deps.env);
    },

    async pollWechatLogin(teamId: string, loginId: string): Promise<ImWechatLoginPoll> {
      const result = await wechatLoginAdapter().loginWait(loginId, deps.env);
      if (result.status !== 'done') return result;
      const scanner = result.fields.ilinkUserId?.trim() ?? '';
      const pairedSenders: ImPairedSender[] =
        scanner === '' ? [] : [{ id: scanner, name: null, chatKey: scanner, addedAt: nowMs() }];
      const connection = await service.createConnection(teamId, 'wechat', result.fields, {
        pairedSenders,
      });
      return { status: 'done', connection };
    },

    async deleteConnection(teamId: string, connId: string): Promise<{ ok: true }> {
      requireConn(teamId, connId);
      const session = live.get(connId);
      live.delete(connId);
      const connOrigins = deps.db
        .select({ stepId: imTurnOrigin.stepId })
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.connId, connId))
        .all();
      for (const origin of connOrigins) mixed.add(origin.stepId);
      deps.db.delete(imTurnOrigin).where(eq(imTurnOrigin.connId, connId)).run();
      cancelPendingEffects(
        deps.db,
        and(
          eq(externalEffect.kind, 'im-send'),
          sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
        ),
      );
      deps.db.delete(imPairingRequest).where(eq(imPairingRequest.connId, connId)).run();
      deps.db.delete(imConnection).where(eq(imConnection.id, connId)).run();
      if (session !== undefined) await session.stop().catch(() => {});
      return { ok: true };
    },

    async reconnectConnection(teamId: string, connId: string): Promise<ImConnectionRecord> {
      const row = requireConn(teamId, connId);
      if (!isSupportedPlatform(row.platform)) {
        throw new HttpError(400, `im platform ${row.platform} is not supported`);
      }
      const session = live.get(connId);
      if (session !== undefined) {
        live.delete(connId);
        await session.stop().catch(() => {});
      }
      delivery.clearSendFailure(connId);
      markStatus(connId, 'connecting', null);
      await startConnection(row.id);
      const fresh = connRow(connId);
      if (fresh === undefined) throw new HttpError(404, `im connection ${connId}`);
      return recordOf(fresh);
    },

    listPairingRequests(teamId: string): ImPairingRequestRecord[] {
      const now = nowMs();
      const rows = deps.db
        .select({ request: imPairingRequest, platform: imConnection.platform })
        .from(imPairingRequest)
        .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
        .where(and(eq(imConnection.teamId, teamId), inArray(imConnection.platform, IM_PLATFORMS)))
        .orderBy(desc(imPairingRequest.requestedAt))
        .limit(100)
        .all();
      return rows
        .filter(
          ({ request }) =>
            !(request.status === 'pending' && isPairingExpired(request.requestedAt, now)),
        )
        .map(({ request, platform }) => ({
          id: request.id,
          connId: request.connId,
          platform,
          senderId: request.senderId,
          senderName: request.senderName,
          chatKey: request.chatKey,
          status: request.status,
          requestedAt: request.requestedAt,
          decidedAt: request.decidedAt,
        }));
    },

    listDiagnostics(
      teamId: string,
      opts?: { connId?: string; limit?: number },
    ): ImDiagnosticEvent[] {
      const all = diagnosticsByTeam.get(teamId) ?? [];
      const connFilter = opts?.connId?.trim();
      const filtered =
        connFilter !== undefined && connFilter !== ''
          ? all.filter((ev) => ev.connId === connFilter)
          : all;
      const rawLimit = opts?.limit ?? IM_DIAGNOSTICS_MAX_EVENTS;
      const truncated = Math.trunc(rawLimit);
      const limit =
        Number.isFinite(rawLimit) && truncated >= 1
          ? Math.min(truncated, IM_DIAGNOSTICS_MAX_EVENTS)
          : IM_DIAGNOSTICS_MAX_EVENTS;
      return filtered.slice(-limit).reverse();
    },

    async decidePairingRequest(
      teamId: string,
      requestId: string,
      decision: 'approved' | 'rejected',
    ): Promise<ImPairingRequestRecord> {
      const found = deps.db
        .select({ request: imPairingRequest, conn: imConnection })
        .from(imPairingRequest)
        .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
        .where(eq(imPairingRequest.id, requestId))
        .get();
      if (
        found === undefined ||
        found.conn.teamId !== teamId ||
        !isSupportedPlatform(found.conn.platform)
      ) {
        throw new HttpError(404, `im pairing request ${requestId}`);
      }
      if (found.request.status !== 'pending') {
        throw new HttpError(409, 'pairing request already decided');
      }
      const now = nowMs();
      if (isPairingExpired(found.request.requestedAt, now)) {
        deps.db
          .update(imPairingRequest)
          .set({ codeHash: null, updatedAt: now })
          .where(eq(imPairingRequest.id, requestId))
          .run();
        throw new HttpError(410, 'pairing request expired');
      }
      deps.db.transaction(() => {
        deps.db
          .update(imPairingRequest)
          .set({ status: decision, codeHash: null, decidedAt: now, updatedAt: now })
          .where(eq(imPairingRequest.id, requestId))
          .run();
        if (decision === 'approved') {
          const sender: ImPairedSender = {
            id: found.request.senderId,
            name: found.request.senderName,
            chatKey: found.request.chatKey,
            addedAt: now,
          };
          const existing = found.conn.pairedSenders;
          if (!existing.some((entry) => entry.id === sender.id)) {
            deps.db
              .update(imConnection)
              .set({ pairedSenders: [...existing, sender], updatedAt: now })
              .where(eq(imConnection.id, found.conn.id))
              .run();
          }
        }
      });
      if (decision === 'approved') {
        delivery.enqueueSend(
          found.conn.id,
          {
            chatKey: found.request.chatKey,
            text: serverText(imLocale(), 'im_pairing_approved'),
          },
          { kind: 'imConnection', id: found.conn.id, dedupe: `paired:${found.request.senderId}` },
        );
      }
      const row = deps.db
        .select()
        .from(imPairingRequest)
        .where(eq(imPairingRequest.id, requestId))
        .get();
      if (row === undefined) throw new HttpError(404, `im pairing request ${requestId}`);
      return {
        id: row.id,
        connId: row.connId,
        platform: found.conn.platform,
        senderId: row.senderId,
        senderName: row.senderName,
        chatKey: row.chatKey,
        status: row.status,
        requestedAt: row.requestedAt,
        decidedAt: row.decidedAt,
      };
    },

    async approvePairingCode(teamId: string, rawCode: string): Promise<ImPairingRequestRecord> {
      const normalized = rawCode.trim().toUpperCase();
      if (!isValidPairingCode(normalized)) {
        throw new HttpError(400, 'invalid pairing code');
      }
      const found = deps.db
        .select({ request: imPairingRequest })
        .from(imPairingRequest)
        .innerJoin(imConnection, eq(imPairingRequest.connId, imConnection.id))
        .where(
          and(
            eq(imPairingRequest.codeHash, hashCredential(normalized)),
            eq(imConnection.teamId, teamId),
          ),
        )
        .get();
      if (found === undefined) throw new HttpError(404, 'pairing code not found');
      const now = nowMs();
      if (isPairingExpired(found.request.requestedAt, now)) {
        // Retire only the code: the request stays pending so the sender can be
        // issued a fresh one on their next message.
        deps.db
          .update(imPairingRequest)
          .set({ codeHash: null, updatedAt: now })
          .where(eq(imPairingRequest.id, found.request.id))
          .run();
        throw new HttpError(410, 'pairing code expired');
      }
      return service.decidePairingRequest(teamId, found.request.id, 'approved');
    },

    async resume(): Promise<void> {
      const rows = deps.db
        .select()
        .from(imConnection)
        .where(
          and(
            inArray(imConnection.status, ['connecting', 'ready', 'degraded']),
            inArray(imConnection.platform, IM_PLATFORMS),
          ),
        )
        .all();
      for (const row of rows) {
        await startConnection(row.id).catch(() => {});
      }
      await drainEffects(deps.db, effectRegistry).catch(() => {});
    },

    async shutdown(): Promise<void> {
      for (const timer of pendingStatusTimers.values()) clearTimeout(timer);
      pendingStatusTimers.clear();
      const sessions = [...live.values()];
      live.clear();
      for (const session of sessions) {
        await session.stop().catch(() => {});
      }
    },
  };

  return service;
}
