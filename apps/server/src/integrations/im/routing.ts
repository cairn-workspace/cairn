import type { Locale } from '@cairn/shared';
import {
  conversationPublicUrl,
  imPlatformOfTranscriptRow,
  imTranscriptRowId,
  serverText,
} from '@cairn/shared';
import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  externalEffect,
  type imConnection,
  imTurnOrigin,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { stopChiefTurn } from '../../services/coordinator/coordinator-turns.js';
import {
  type ChiefDeps,
  coordinatorThreadRow,
  enqueueChiefStep,
  ensureChief,
  insertChiefMessageOnce,
} from '../../services/coordinator/service.js';
import { turnProvenance } from '../../services/oar/turn-provenance.js';
import { messageThreadAsUser } from '../../services/tasks/thread-message.js';
import type { ImSendScope } from './delivery.js';
import {
  blockFallbacks,
  inboundPrompt,
  inboundUserText,
  turnFailureText,
  unsentFinalAssistantText,
} from './formatting.js';
import type { ImStepRow } from './runtime.js';
import type {
  ImCardMessageRef,
  ImInboundAction,
  ImInboundMessage,
  ImLiveSession,
  ImOutboundMessage,
} from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

export interface Origin {
  connId: string;
  chatKey: string;
  senderId: string;
  threadId: string;
}

export interface ImRoutingDeps {
  deps: ChiefDeps;
  imLocale(): Locale;
  publicUrl?: string;
  statusCardDelayMs: number;
  live: Map<string, ImLiveSession>;
  mixed: Set<string>;
  imOwnedMessageIds: Set<string>;
  stepInboundRefs: Map<string, { connId: string; chatKey: string; messageId: string }[]>;
  activeStatusByChat: Map<string, ImCardMessageRef>;
  pendingStatusTimers: Map<string, ReturnType<typeof setTimeout>>;
  cancelPendingStatusTimer(chatStateKey: string): void;
  chainChatTask(connId: string, chatKey: string, task: () => Promise<void>): void;
  safeReact(
    connId: string,
    session: ImLiveSession,
    chatKey: string,
    messageId: string,
    emoji: string,
    action: 'add' | 'remove',
  ): Promise<void>;
  safeTyping(
    connId: string,
    session: ImLiveSession,
    chatKey: string,
    state: 'start' | 'stop',
  ): Promise<void>;
  enqueueSend(connId: string, rawMsg: ImOutboundMessage, scope?: ImSendScope): void;
  sendToOrigin(
    origin: { connId: string; chatKey: string; senderId: string },
    text: string,
    stepRef: { id: string; claimedAt?: number | null },
  ): void;
}

export function createImRouting(ctx: ImRoutingDeps) {
  const { deps } = ctx;

  const originOf = (stepId: string): Origin | undefined => {
    const row = deps.db.select().from(imTurnOrigin).where(eq(imTurnOrigin.stepId, stepId)).get();
    if (row === undefined) return undefined;
    return {
      connId: row.connId,
      chatKey: row.chatKey,
      senderId: row.senderId,
      threadId: row.threadId,
    };
  };

  const attachOrigin = (
    connId: string,
    action: ImInboundAction,
    threadId: string,
    stepId: string,
  ): void => {
    deps.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId,
        chatKey: action.chat.key,
        senderId: action.sender.id,
        threadId,
        createdAt: nowMs(),
      })
      .onConflictDoNothing()
      .run();
  };

  const turnOwners = (stepId: string): Set<string> => {
    const owners = new Set<string>();
    const inputs = deps.db
      .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.stepId, stepId), ne(coordinatorInput.state, 'released')))
      .all();
    for (const input of inputs) {
      for (const id of input.ownerMessageIds ?? []) owners.add(id);
    }
    return owners;
  };

  const imOwned = (id: string): boolean => {
    if (imPlatformOfTranscriptRow(id) !== null) return true;
    if (ctx.imOwnedMessageIds.has(id)) return true;
    const found = deps.db
      .select({ id: externalEffect.id })
      .from(externalEffect)
      .where(
        and(
          eq(externalEffect.kind, 'im-send'),
          sql`exists (select 1 from json_each(${externalEffect.payload}, '$.owned') where value = ${id})`,
        ),
      )
      .get();
    if (found === undefined) return false;
    ctx.imOwnedMessageIds.add(id);
    return true;
  };

  const turnIsImOnly = (stepId: string): boolean => {
    if (ctx.mixed.has(stepId)) return false;
    for (const id of turnOwners(stepId)) {
      if (!imOwned(id)) return false;
    }
    return true;
  };

  const noticeOrigins = (threadId: string) =>
    deps.db
      .select({ id: coordinatorInput.stepId, createdAt: coordinatorInput.createdAt })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'consumed')))
      .all()
      .flatMap((input) => {
        const origin = originOf(input.id);
        return origin !== undefined && turnIsImOnly(input.id)
          ? [{ row: { id: input.id, claimedAt: input.createdAt }, origin }]
          : [];
      });

  const stepAlreadySentToIm = (stepId: string): boolean =>
    deps.db
      .select({ id: externalEffect.id })
      .from(externalEffect)
      .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.stepId, stepId)))
      .get() !== undefined;

  const trackInboundLifecycle = (
    connId: string,
    msg: ImInboundMessage,
    stepId: string,
    threadId: string,
  ): void => {
    const refs = ctx.stepInboundRefs.get(stepId) ?? [];
    refs.push({ connId, chatKey: msg.chat.key, messageId: msg.messageId });
    ctx.stepInboundRefs.set(stepId, refs);
    const chatStateKey = `${connId}\n${msg.chat.key}`;
    ctx.cancelPendingStatusTimer(chatStateKey);
    const configuredBaseUrl =
      ctx.publicUrl !== undefined
        ? ctx.publicUrl
        : (process.env.CAIRN_PUBLIC_URL ?? '').trim() || process.env.CAIRN_WEB_ORIGIN;
    const deepLink = conversationPublicUrl(configuredBaseUrl, threadId);
    const statusText =
      deepLink !== ''
        ? `${serverText(ctx.imLocale(), 'im_working')} (${deepLink})`
        : serverText(ctx.imLocale(), 'im_working');
    const timer = setTimeout(() => {
      ctx.pendingStatusTimers.delete(chatStateKey);
      ctx.chainChatTask(connId, msg.chat.key, async () => {
        const session = ctx.live.get(connId);
        if (session === undefined) return;
        if (!ctx.activeStatusByChat.has(chatStateKey) && session.postStatus !== undefined) {
          const ref = await session.postStatus(msg.chat.key, statusText).catch(() => null);
          if (ref !== null) ctx.activeStatusByChat.set(chatStateKey, ref);
        }
      });
    }, ctx.statusCardDelayMs);
    timer.unref?.();
    ctx.pendingStatusTimers.set(chatStateKey, timer);
    ctx.chainChatTask(connId, msg.chat.key, async () => {
      const session = ctx.live.get(connId);
      if (session === undefined) return;
      await ctx.safeTyping(connId, session, msg.chat.key, 'start');
      await ctx.safeReact(connId, session, msg.chat.key, msg.messageId, 'eyes', 'add');
    });
  };

  const handleStopCommand = (connId: string, row: ConnectionRow, msg: ImInboundMessage): void => {
    const active = deps.db
      .select({
        stepId: imTurnOrigin.stepId,
        threadId: imTurnOrigin.threadId,
      })
      .from(imTurnOrigin)
      .innerJoin(chiefThread, eq(chiefThread.id, imTurnOrigin.threadId))
      .where(
        and(
          eq(imTurnOrigin.connId, connId),
          eq(imTurnOrigin.chatKey, msg.chat.key),
          eq(imTurnOrigin.senderId, msg.sender.id),
          isNotNull(chiefThread.activeRun),
        ),
      )
      .orderBy(desc(imTurnOrigin.createdAt))
      .get();
    if (active === undefined) {
      ctx.enqueueSend(
        connId,
        {
          chatKey: msg.chat.key,
          text: serverText(ctx.imLocale(), 'im_stop_none_active'),
          replyToMessageId: msg.messageId,
        },
        { kind: 'imConnection', id: connId, dedupe: `stop-idle:${msg.messageId}` },
      );
      return;
    }
    const owners = deps.db
      .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, active.stepId))
      .all()
      .flatMap((input) => input.ownerMessageIds ?? []);
    try {
      stopChiefTurn(deps, row.teamId, active.threadId, owners[0]);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 409)) throw err;
    }
  };

  const handleDirectTaskCommand = (
    connId: string,
    row: ConnectionRow,
    msg: ImInboundMessage,
    seqNum: number,
    directContent: string,
  ): boolean => {
    if (!Number.isInteger(seqNum) || seqNum <= 0 || directContent === '') return false;
    const targets = deps.db
      .select({ id: todo.id, seqNum: todo.seqNum })
      .from(todo)
      .where(and(eq(todo.teamId, row.teamId), eq(todo.seqNum, seqNum), isNull(todo.archivedAt)))
      .all();
    if (targets.length !== 1 || targets[0] === undefined) return false;
    const target = targets[0];
    ctx.chainChatTask(connId, msg.chat.key, async () => {
      try {
        const sent = await messageThreadAsUser(
          deps as never,
          row.teamId,
          target.id,
          { content: directContent, clientMessageId: `im:${connId}:${msg.messageId}` },
          { origin: 'user' },
        );
        ctx.enqueueSend(
          connId,
          {
            chatKey: msg.chat.key,
            text: `✓ #${target.seqNum} (${sent.delivered})`,
            replyToMessageId: msg.messageId,
          },
          { kind: 'imConnection', id: connId, dedupe: `direct:${msg.messageId}` },
        );
      } catch (err) {
        ctx.enqueueSend(
          connId,
          {
            chatKey: msg.chat.key,
            text: err instanceof Error ? err.message : String(err),
            replyToMessageId: msg.messageId,
          },
          { kind: 'imConnection', id: connId, dedupe: `direct-err:${msg.messageId}` },
        );
      }
    });
    return true;
  };

  const coalesceOrEnqueueInbound = (
    connId: string,
    row: ConnectionRow,
    msg: ImInboundMessage,
    stored: { id: string; name: string; key: string }[],
    dropped: number,
  ): void => {
    const chiefRow = ensureChief(deps, row.teamId);
    const threadRow = coordinatorThreadRow(deps, chiefRow);
    const bodyText = inboundPrompt(row.platform, msg, stored, dropped);
    const userText = inboundUserText(msg, stored);
    const userRowValues = (stepId: string, seq: number) => ({
      id: imTranscriptRowId(row.platform, stepId, seq),
      threadId: threadRow.id,
      role: 'user' as const,
      content: userText,
      projectId: threadRow.projectId,
      origin: 'user' as const,
      createdAt: nowMs(),
    });
    const writeUserRow = (stepId: string, seq: number) => {
      if (userText === '') return null;
      const values = userRowValues(stepId, seq);
      const written = insertChiefMessageOnce(deps.db, values);
      return written === null ? null : values;
    };
    const rowSeq = (stepId: string): number => {
      if (userText === '') return 0;
      const base = imTranscriptRowId(row.platform, stepId);
      const prefix = `${base}%`;
      return deps.db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(and(eq(chiefMessage.threadId, threadRow.id), sql`${chiefMessage.id} like ${prefix}`))
        .all()
        .filter((entry) => entry.id === base || /^-\d+$/.test(entry.id.slice(base.length))).length;
    };
    let coalescedRow: ReturnType<typeof writeUserRow> = null;
    let coalescedStepId: string | null = null;
    const coalescePending = () => {
      const threadState = deps.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadRow.id))
        .get();
      const activeRun = threadState?.activeRun;
      const activeStepId =
        typeof activeRun === 'object' &&
        activeRun !== null &&
        'stepId' in activeRun &&
        typeof activeRun.stepId === 'string' &&
        activeRun.stepId !== ''
          ? activeRun.stepId
          : null;
      const pendingRows = deps.db
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, threadRow.id),
            eq(coordinatorInput.state, 'pending'),
            eq(coordinatorInput.kind, 'initial'),
            isNull(coordinatorInput.conversationId),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      for (const candidate of pendingRows) {
        if (candidate.conversationId !== null) continue;
        if (
          activeStepId !== null &&
          (candidate.stepId === activeStepId || candidate.id === activeStepId)
        ) {
          continue;
        }
        const origin = originOf(candidate.stepId);
        if (
          origin === undefined ||
          origin.connId !== connId ||
          origin.chatKey !== msg.chat.key ||
          !(turnProvenance(candidate.content) ?? '').startsWith('im:') ||
          !turnIsImOnly(candidate.id)
        ) {
          continue;
        }
        const updatedPrompt = candidate.content
          ? `${candidate.content}\n\n---\n\n${bodyText}`
          : bodyText;
        const written = writeUserRow(candidate.id, rowSeq(candidate.id) + 1);
        if (written === null && userText !== '') continue;
        const ownerMessageIds =
          written === null
            ? candidate.ownerMessageIds
            : [...(candidate.ownerMessageIds ?? []), written.id];
        const res = deps.db
          .update(coordinatorInput)
          .set({ content: updatedPrompt, ownerMessageIds })
          .where(
            and(
              eq(coordinatorInput.id, candidate.id),
              eq(coordinatorInput.state, 'pending'),
              isNull(coordinatorInput.conversationId),
            ),
          )
          .run();
        if (res.changes === 1) {
          coalescedRow = written;
          coalescedStepId = candidate.id;
          return true;
        }
        if (written !== null) {
          deps.db.delete(chiefMessage).where(eq(chiefMessage.id, written.id)).run();
        }
      }
      return false;
    };
    if (deps.db.transaction(() => coalescePending())) {
      if (coalescedRow !== null) deps.convHub?.publishMessage(threadRow.id, coalescedRow);
      if (coalescedStepId !== null)
        trackInboundLifecycle(connId, msg, coalescedStepId, threadRow.id);
      return;
    }
    const stepId = newRecordId();
    const userRow = deps.db.transaction(() => {
      const written = writeUserRow(stepId, 1);
      enqueueChiefStep(deps, threadRow.id, {
        id: stepId,
        prompt: bodyText,
        trigger: 'wake',
        provenance: `im:${row.platform}:${connId}:${msg.chat.key}`,
        ownerMessageIds: written === null ? [] : [written.id],
        turnOrigin: 'woken',
      });
      return written;
    });
    if (userRow !== null) deps.convHub?.publishMessage(threadRow.id, userRow);
    deps.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId,
        chatKey: msg.chat.key,
        senderId: msg.sender.id,
        threadId: threadRow.id,
        createdAt: nowMs(),
      })
      .onConflictDoNothing()
      .run();
    trackInboundLifecycle(connId, msg, stepId, threadRow.id);
  };

  const turnFinished = (stepRow: ImStepRow): void => {
    if (stepRow.kind !== 'chief') return;
    const origin = originOf(stepRow.id);
    const inboundRefs = ctx.stepInboundRefs.get(stepRow.id) ?? [];
    ctx.stepInboundRefs.delete(stepRow.id);
    const settleChatLifecycle = (connId: string, chatKey: string) => {
      const terminalEmoji =
        stepRow.status === 'stopped'
          ? 'black_square_for_stop'
          : stepRow.status === 'failed'
            ? 'x'
            : 'white_check_mark';
      ctx.chainChatTask(connId, chatKey, async () => {
        const session = ctx.live.get(connId);
        if (session === undefined) return;
        const chatStateKey = `${connId}\n${chatKey}`;
        ctx.cancelPendingStatusTimer(chatStateKey);
        const statusRef = ctx.activeStatusByChat.get(chatStateKey);
        if (statusRef !== undefined) {
          ctx.activeStatusByChat.delete(chatStateKey);
          await session.clearStatus?.(statusRef).catch(() => {});
        }
        for (const ref of inboundRefs) {
          await ctx.safeReact(connId, session, ref.chatKey, ref.messageId, 'eyes', 'remove');
          await ctx.safeReact(connId, session, ref.chatKey, ref.messageId, terminalEmoji, 'add');
        }
        await ctx.safeTyping(connId, session, chatKey, 'stop');
      });
    };
    if (origin === undefined) {
      const first = inboundRefs[0];
      if (first !== undefined) {
        settleChatLifecycle(first.connId, first.chatKey);
      }
      return;
    }
    deps.db.delete(imTurnOrigin).where(eq(imTurnOrigin.stepId, stepRow.id)).run();
    if (!turnIsImOnly(stepRow.id)) {
      ctx.mixed.add(stepRow.id);
      settleChatLifecycle(origin.connId, origin.chatKey);
      return;
    }
    if (stepRow.status === 'failed') {
      ctx.sendToOrigin(origin, turnFailureText(deps.db, ctx.imLocale(), stepRow), stepRow);
    } else if (stepRow.status === 'stopped') {
      ctx.sendToOrigin(origin, serverText(ctx.imLocale(), 'im_turn_stopped'), stepRow);
    } else {
      const text = unsentFinalAssistantText(deps.db, stepRow, { isDirectUserTurn: true });
      const reply = [...blockFallbacks(deps.db, stepRow), ...(text === null ? [] : [text])];
      if (reply.length > 0) ctx.sendToOrigin(origin, reply.join('\n\n'), stepRow);
    }
    settleChatLifecycle(origin.connId, origin.chatKey);
  };

  return {
    originOf,
    attachOrigin,
    turnIsImOnly,
    noticeOrigins,
    stepAlreadySentToIm,
    handleStopCommand,
    handleDirectTaskCommand,
    coalesceOrEnqueueInbound,
    turnFinished,
  };
}
