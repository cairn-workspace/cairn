import type {
  ImConnectionRecord,
  ImDiagnosticEvent,
  ImPairedSender,
  ImPairingRequestRecord,
  ImPlatform,
  ImWechatLoginPoll,
  ImWechatLoginStart,
} from '@cairn/shared';
import { isStrictNoop } from '../../lib/noop.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { readQuestion } from '../../runtime/coordinator/coordinator-question-store.js';
import type { ChiefDeps } from '../../runtime/coordinator/service.js';
import type { OarApprovalSettlement } from '../../runtime/oar/oar-control-plane-hooks.js';
import type { OarWorkerDispatchDeps } from '../../runtime/oar/oar-worker-dispatch.js';
import { createImCardHandler } from './cards.js';
import { createImConnectionManager } from './connections.js';
import { awaySubjectSeen, createImDelivery } from './delivery.js';
import { questionCard } from './formatting.js';
import { createImInboundHandler } from './inbound.js';
import { parseOwnerAllowlist } from './pairing.js';
import { createImPairingStore } from './pairing-store.js';
import { createImRouting } from './routing.js';
import type { ImAwayNoticeInput, ImRuntimeHooks, ImStepRow } from './runtime.js';
import type { ImAdapter, ImCardMessageRef, ImEnv, ImLiveSession } from './types.js';

export interface ImServiceDeps extends ChiefDeps {
  githubAppTokenSocket?: string | null | undefined;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  syncOarApproval?: ((settled: OarApprovalSettlement) => Promise<void> | void) | undefined;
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

const IM_STATUS_CARD_DELAY_MS = 5_000;

export function createImService(deps: ImServiceDeps): ImService {
  const imLocale = () => deps.user.locale ?? 'zh';
  const live = new Map<string, ImLiveSession>();
  const mixed = new Set<string>();
  const imOwnedMessageIds = new Set<string>();
  const queueChains = new Map<string, Promise<void>>();
  const activeStatusByChat = new Map<string, ImCardMessageRef>();
  const pendingStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const ownerAllowlist = parseOwnerAllowlist(
    deps.ownerAllowlist ?? process.env.CAIRN_IM_OWNER_ALLOWLIST,
  );
  const statusCardDelayMs = deps.statusCardDelayMs ?? IM_STATUS_CARD_DELAY_MS;
  const stepInboundRefs = new Map<
    string,
    { connId: string; chatKey: string; messageId: string }[]
  >();

  const connections = createImConnectionManager({
    db: deps.db,
    box: deps.box,
    env: deps.env,
    user: deps.user,
    adapters: deps.adapters,
    imLocale,
    live,
    mixed,
    pendingStatusTimers,
    onMessage: (connId, msg) => inbound.onMessage(connId, msg),
    onAction: (connId, action) => inbound.onAction(connId, action),
    clearSendFailure: (connId) => delivery.clearSendFailure(connId),
  });

  const delivery = createImDelivery({
    db: deps.db,
    env: deps.env,
    live,
    imOwnedMessageIds,
    queueChains,
    activeStatusByChat,
    pendingStatusTimers,
    connRow: connections.connRow,
    ownerAllowlist,
    imLocale,
    recordDiagnostic: connections.recordDiagnostic,
    markStatus: connections.markStatus,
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

  const pairingStore = createImPairingStore({
    db: deps.db,
    ownerAllowlist,
    imLocale,
    enqueueSend: delivery.enqueueSend,
    recordDiagnostic: connections.recordDiagnostic,
  });

  const answerCard = createImCardHandler({
    deps,
    imLocale,
    live,
    enqueueSend: delivery.enqueueSend,
    attachOrigin: routing.attachOrigin,
    hasOwnerAccess: pairingStore.ownerAccessFor,
  });

  const inbound = createImInboundHandler({
    db: deps.db,
    attachmentsDir: deps.attachmentsDir,
    live,
    imLocale,
    connRow: connections.connRow,
    persistPollOffset: connections.persistPollOffset,
    persistAllowlistedOwnerSender: pairingStore.persistAllowlistedOwnerSender,
    knownSender: pairingStore.knownSender,
    ownerAccessFor: pairingStore.ownerAccessFor,
    recordPairingRequest: pairingStore.recordPairingRequest,
    recordDiagnostic: connections.recordDiagnostic,
    markNoticeSenderReachable: delivery.markNoticeSenderReachable,
    enqueueSend: delivery.enqueueSend,
    answerCard,
    handleStopCommand: routing.handleStopCommand,
    handleDirectTaskCommand: routing.handleDirectTaskCommand,
    coalesceOrEnqueueInbound: routing.coalesceOrEnqueueInbound,
  });

  return {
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

    listConnections: connections.listConnections,
    createConnection: connections.createConnection,
    startWechatLogin: connections.startWechatLogin,
    pollWechatLogin: connections.pollWechatLogin,
    deleteConnection: connections.deleteConnection,
    reconnectConnection: connections.reconnectConnection,
    listPairingRequests: pairingStore.listPairingRequests,
    listDiagnostics: connections.listDiagnostics,
    decidePairingRequest: pairingStore.decidePairingRequest,
    approvePairingCode: pairingStore.approvePairingCode,
    resume: connections.resume,
    shutdown: connections.shutdown,
  };
}
