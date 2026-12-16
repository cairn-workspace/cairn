import type { TodoRecord } from '@cairn/shared';
import {
  DEFAULT_MAX_SWARM_BOUNCE_ROUNDS,
  extractBoardMentions,
  type PostTodoBoardMessageBody,
  type PostTodoBoardMessageResponse,
  postTodoBoardMessageResponseSchema,
  type TodoBoardAttachment,
  type TodoBoardMember,
  type TodoBoardMemberState,
  type TodoBoardMessage,
  type TodoBoardQuery,
  type TodoBoardResponse,
  type TodoBoardSenderKind,
  type TodoBoardStatusTag,
  type TodoSwarmStage,
  type TodoSwarmSummary,
  type TodoSwarmTier,
  todoBoardQuerySchema,
  todoBoardResponseSchema,
  todoBoardStreamEventSchema,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { attachment, session, todo, todoBoardMessage, todoSwarmState } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { TeamStreamHub } from './events.js';
import type { OarStreamStore } from './oar-stream-store.js';

const WORKING_OAR_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const;

const FAILED_OAR_STATUSES = ['failed', 'rate_limited'] as const;

export interface TodoBoardDeps {
  readonly db: Db;
  readonly hub?: Pick<TeamStreamHub, 'publish' | 'publishTodoDoc'>;
  readonly store?: OarStreamStore | null;
  readonly resolveModelId?: (sessionId: string) => string | null;
  readonly readTodo?: (todoId: string) => TodoRecord | null;
}

type TodoSlice = {
  readonly id: string;
  readonly teamId: string;
  readonly phase: string;
  readonly latestBuildId: string | null;
};

type SwarmStateRow = typeof todoSwarmState.$inferSelect;
type BoardMessageRow = typeof todoBoardMessage.$inferSelect;

function memberStateOf(
  sessionStatus: string | undefined,
  todoPhase: string,
  swarmStage: TodoSwarmStage,
): TodoBoardMemberState {
  if (
    sessionStatus !== undefined &&
    (WORKING_OAR_STATUSES as readonly string[]).includes(sessionStatus)
  ) {
    return 'working';
  }
  if (
    sessionStatus !== undefined &&
    (FAILED_OAR_STATUSES as readonly string[]).includes(sessionStatus)
  ) {
    return 'failed';
  }
  if (todoPhase === 'done' || swarmStage === 'approved') {
    return 'done';
  }
  return 'sleeping';
}

function modelIdOfSession(
  deps: Pick<TodoBoardDeps, 'store' | 'resolveModelId'>,
  sessionId: string | null,
): string | null {
  if (!sessionId) return null;
  if (deps.resolveModelId) {
    const viaResolver = deps.resolveModelId(sessionId);
    if (viaResolver !== null && viaResolver.trim() !== '') return viaResolver.trim();
  }
  if (!deps.store) return null;
  const raw = deps.store.readSessionMetadata(sessionId)?.model;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function ensureTodoSwarmState(
  db: Db,
  input: {
    todoId: string;
    teamId: string;
    tier: TodoSwarmTier;
    stage?: TodoSwarmStage;
    authorSessionId?: string | null;
    maxBounceRounds?: number;
  },
): SwarmStateRow {
  const existing = db
    .select()
    .from(todoSwarmState)
    .where(eq(todoSwarmState.todoId, input.todoId))
    .get();
  const at = nowMs();
  if (existing !== undefined) {
    const nextAuthor = input.authorSessionId ?? existing.authorSessionId;
    if (nextAuthor !== existing.authorSessionId) {
      db.update(todoSwarmState)
        .set({ authorSessionId: nextAuthor, updatedAt: at })
        .where(eq(todoSwarmState.todoId, input.todoId))
        .run();
    }
    return (
      db.select().from(todoSwarmState).where(eq(todoSwarmState.todoId, input.todoId)).get() ??
      existing
    );
  }
  const row: SwarmStateRow = {
    todoId: input.todoId,
    teamId: input.teamId,
    tier: input.tier,
    stage: input.stage ?? 'authoring',
    authorSessionId: input.authorSessionId ?? null,
    verifierSessionId: null,
    bounceRound: 0,
    maxBounceRounds: input.maxBounceRounds ?? DEFAULT_MAX_SWARM_BOUNCE_ROUNDS,
    lastNotifiedAuthorSeq: 0,
    lastNotifiedVerifierSeq: 0,
    updatedAt: at,
  };
  db.insert(todoSwarmState).values(row).run();
  return row;
}

export function findTodoForSwarmSession(
  db: Db,
  teamId: string,
  sessionId: string,
): {
  todoRow: typeof todo.$inferSelect;
  role: 'author' | 'verifier';
  swarmState: SwarmStateRow | null;
} | null {
  const byVerifier = db
    .select()
    .from(todoSwarmState)
    .where(and(eq(todoSwarmState.teamId, teamId), eq(todoSwarmState.verifierSessionId, sessionId)))
    .get();
  if (byVerifier !== undefined) {
    const todoRow = db.select().from(todo).where(eq(todo.id, byVerifier.todoId)).get();
    if (todoRow !== undefined) {
      return { todoRow, role: 'verifier', swarmState: byVerifier };
    }
  }
  const byAuthor = db
    .select()
    .from(todoSwarmState)
    .where(and(eq(todoSwarmState.teamId, teamId), eq(todoSwarmState.authorSessionId, sessionId)))
    .get();
  if (byAuthor !== undefined) {
    const todoRow = db.select().from(todo).where(eq(todo.id, byAuthor.todoId)).get();
    if (todoRow !== undefined) {
      return { todoRow, role: 'author', swarmState: byAuthor };
    }
  }
  const byLatestBuild = db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, sessionId)))
    .get();
  if (byLatestBuild !== undefined) {
    const swarmState =
      db.select().from(todoSwarmState).where(eq(todoSwarmState.todoId, byLatestBuild.id)).get() ??
      null;
    return { todoRow: byLatestBuild, role: 'author', swarmState };
  }
  return null;
}

export function isAttachmentAuthorizedByTodoBoard(
  db: Db,
  teamId: string,
  sessionId: string,
  attachmentId: string,
): boolean {
  const found = findTodoForSwarmSession(db, teamId, sessionId);
  if (found === null) return false;
  const att = db
    .select({
      id: attachment.id,
      todoId: attachment.todoId,
      createdBy: attachment.createdBy,
    })
    .from(attachment)
    .where(and(eq(attachment.id, attachmentId), eq(attachment.teamId, teamId)))
    .get();
  if (att === undefined) return false;
  if (att.todoId === found.todoRow.id) return true;
  const peerSessionIds = [
    found.todoRow.latestBuildId,
    found.swarmState?.authorSessionId ?? null,
    found.swarmState?.verifierSessionId ?? null,
  ].filter((id): id is string => id !== null && id !== '');
  if (peerSessionIds.some((pid) => att.createdBy === `oar-session:${pid}`)) {
    return true;
  }
  const boardMessages = db
    .select({ attachmentIds: todoBoardMessage.attachmentIds })
    .from(todoBoardMessage)
    .where(eq(todoBoardMessage.todoId, found.todoRow.id))
    .all();
  return boardMessages.some((msg) => msg.attachmentIds.includes(attachmentId));
}

export function hydrateTodoSwarmSummaries(
  deps: Pick<TodoBoardDeps, 'db' | 'store' | 'resolveModelId'>,
  rows: readonly TodoSlice[],
): Map<string, TodoSwarmSummary> {
  const result = new Map<string, TodoSwarmSummary>();
  if (rows.length === 0) return result;
  const ids = rows.map((r) => r.id);
  const stateRows = deps.db
    .select()
    .from(todoSwarmState)
    .where(inArray(todoSwarmState.todoId, ids))
    .all();
  const stateByTodoId = new Map(stateRows.map((row) => [row.todoId, row]));

  const statRows = deps.db
    .select({
      todoId: todoBoardMessage.todoId,
      messageCount: sql<number>`count(*)`,
      lastSeq: sql<number>`coalesce(max(${todoBoardMessage.seq}), 0)`,
      lastActivityAt: sql<number>`coalesce(max(${todoBoardMessage.createdAt}), 0)`,
    })
    .from(todoBoardMessage)
    .where(inArray(todoBoardMessage.todoId, ids))
    .groupBy(todoBoardMessage.todoId)
    .all();
  const statsByTodoId = new Map(statRows.map((row) => [row.todoId, row]));

  const sessionIds = new Set<string>();
  for (const row of rows) {
    if (row.latestBuildId !== null) sessionIds.add(row.latestBuildId);
    const st = stateByTodoId.get(row.id);
    if (st?.authorSessionId) sessionIds.add(st.authorSessionId);
    if (st?.verifierSessionId) sessionIds.add(st.verifierSessionId);
  }
  const sessionRows =
    sessionIds.size === 0
      ? []
      : deps.db
          .select({
            id: session.id,
            runtime: session.runtime,
            status: session.status,
            kind: session.kind,
          })
          .from(session)
          .where(inArray(session.id, [...sessionIds]))
          .all();
  const sessionById = new Map(sessionRows.map((s) => [s.id, s]));

  for (const row of rows) {
    const st = stateByTodoId.get(row.id);
    const stats = statsByTodoId.get(row.id);
    const messageCount = Number(stats?.messageCount ?? 0);
    if (st === undefined && messageCount === 0) continue;
    if (
      messageCount === 0 &&
      st?.stage === 'authoring' &&
      st.verifierSessionId === null &&
      (row.phase === 'done' ||
        row.phase === 'closed' ||
        row.phase === 'stopped' ||
        row.phase === 'failed')
    ) {
      continue;
    }

    const stage: TodoSwarmStage = st?.stage ?? (row.phase === 'done' ? 'approved' : 'authoring');
    const authorSid = st?.authorSessionId ?? row.latestBuildId;
    const verifierSid = st?.verifierSessionId ?? null;
    const members: TodoBoardMember[] = [];
    if (authorSid !== null) {
      const authorSess = sessionById.get(authorSid);
      members.push({
        name: 'author',
        role: 'author',
        state: memberStateOf(authorSess?.status, row.phase, stage),
        sessionId: authorSid,
        runtime: authorSess?.runtime ?? null,
        modelId: modelIdOfSession(deps, authorSid),
        readOnly: false,
      });
    }
    if (verifierSid !== null) {
      const verifierSess = sessionById.get(verifierSid);
      members.push({
        name: 'verifier',
        role: 'verifier',
        state: memberStateOf(verifierSess?.status, row.phase, stage),
        sessionId: verifierSid,
        runtime: verifierSess?.runtime ?? null,
        modelId: modelIdOfSession(deps, verifierSid),
        readOnly: true,
      });
    }
    const lastActivityAt =
      Number(stats?.lastActivityAt ?? 0) > 0 ? Number(stats?.lastActivityAt) : st?.updatedAt;

    result.set(row.id, {
      stage,
      ...(st?.tier !== undefined ? { tier: st.tier } : {}),
      messageCount,
      bounceRound: st?.bounceRound ?? 0,
      maxBounceRounds: st?.maxBounceRounds ?? DEFAULT_MAX_SWARM_BOUNCE_ROUNDS,
      lastSeq: Number(stats?.lastSeq ?? 0),
      ...(lastActivityAt !== undefined && lastActivityAt > 0 ? { lastActivityAt } : {}),
      verifierSessionId: verifierSid,
      members,
    });
  }
  return result;
}

function hydrateBoardMessages(
  db: Db,
  teamId: string,
  rows: readonly BoardMessageRow[],
): TodoBoardMessage[] {
  const allAttachmentIds = new Set<string>();
  for (const row of rows) {
    for (const attId of row.attachmentIds) allAttachmentIds.add(attId);
  }
  const attachmentsById = new Map<string, TodoBoardAttachment>();
  if (allAttachmentIds.size > 0) {
    const attRows = db
      .select({
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        storageKey: attachment.storageKey,
      })
      .from(attachment)
      .where(and(eq(attachment.teamId, teamId), inArray(attachment.id, [...allAttachmentIds])))
      .all();
    for (const att of attRows) {
      attachmentsById.set(att.id, {
        id: att.id,
        fileName: att.fileName,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        storageKey: att.storageKey,
      });
    }
  }
  return rows.map((row) => {
    const hydratedAttachments = row.attachmentIds
      .map((id) => attachmentsById.get(id))
      .filter((item): item is TodoBoardAttachment => item !== undefined);
    return {
      id: row.id,
      seq: row.seq,
      todoId: row.todoId,
      senderKind: row.senderKind,
      senderName: row.senderName,
      sessionId: row.sessionId,
      mentions: row.mentions,
      statusTag: row.statusTag,
      body: row.body,
      attachmentIds: row.attachmentIds,
      ...(hydratedAttachments.length > 0 ? { attachments: hydratedAttachments } : {}),
      createdAt: row.createdAt,
    };
  });
}

export function readTodoBoard(
  deps: TodoBoardDeps,
  todoRow: TodoSlice,
  rawQuery?: TodoBoardQuery,
): TodoBoardResponse {
  const query = todoBoardQuerySchema.parse(rawQuery ?? {});
  const headRow = deps.db
    .select({ head: sql<number>`coalesce(max(${todoBoardMessage.seq}), 0)` })
    .from(todoBoardMessage)
    .where(eq(todoBoardMessage.todoId, todoRow.id))
    .get();
  const head = Number(headRow?.head ?? 0);
  const rows = deps.db
    .select()
    .from(todoBoardMessage)
    .where(and(eq(todoBoardMessage.todoId, todoRow.id), gt(todoBoardMessage.seq, query.since)))
    .orderBy(asc(todoBoardMessage.seq))
    .limit(query.limit)
    .all();
  const messages = hydrateBoardMessages(deps.db, todoRow.teamId, rows);
  const summary = hydrateTodoSwarmSummaries(deps, [todoRow]).get(todoRow.id) ?? null;
  const members = summary?.members ?? [];
  return todoBoardResponseSchema.parse({
    todoId: todoRow.id,
    head,
    summary,
    members,
    messages,
  });
}

export interface AppendTodoBoardMessageInput extends PostTodoBoardMessageBody {
  readonly todoId: string;
  readonly teamId: string;
  readonly senderKind: TodoBoardSenderKind;
  readonly senderName: string;
  readonly sessionId?: string | null;
}

export function appendTodoBoardMessage(
  deps: TodoBoardDeps,
  input: AppendTodoBoardMessageInput,
): PostTodoBoardMessageResponse & { duplicate: boolean } {
  const statusTag: TodoBoardStatusTag = input.statusTag ?? 'note';
  const mentions = extractBoardMentions(input.body, input.mentions);
  const attachmentIds = [...new Set(input.attachmentIds ?? [])];
  const clientMessageId = input.clientMessageId?.trim() || null;

  const txResult = deps.db.transaction(() => {
    const currentTodo = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.id, input.todoId), eq(todo.teamId, input.teamId)))
      .get();
    if (currentTodo === undefined) {
      throw new Error(`todo ${input.todoId} not found`);
    }

    if (clientMessageId !== null) {
      const existing = deps.db
        .select()
        .from(todoBoardMessage)
        .where(
          and(
            eq(todoBoardMessage.todoId, input.todoId),
            eq(todoBoardMessage.clientMessageId, clientMessageId),
          ),
        )
        .get();
      if (existing !== undefined) {
        const headRow = deps.db
          .select({ head: sql<number>`coalesce(max(${todoBoardMessage.seq}), 0)` })
          .from(todoBoardMessage)
          .where(eq(todoBoardMessage.todoId, input.todoId))
          .get();
        return {
          row: existing,
          head: Number(headRow?.head ?? existing.seq),
          todoRow: currentTodo,
          duplicate: true,
        };
      }
    }

    const headRow = deps.db
      .select({ head: sql<number>`coalesce(max(${todoBoardMessage.seq}), 0)` })
      .from(todoBoardMessage)
      .where(eq(todoBoardMessage.todoId, input.todoId))
      .get();
    const nextSeq = Number(headRow?.head ?? 0) + 1;
    const at = nowMs();
    const inserted: BoardMessageRow = {
      id: newRecordId(),
      todoId: input.todoId,
      teamId: input.teamId,
      seq: nextSeq,
      senderKind: input.senderKind,
      senderName: input.senderName,
      sessionId: input.sessionId ?? null,
      mentions,
      statusTag,
      body: input.body.trim(),
      attachmentIds,
      clientMessageId,
      createdAt: at,
    };
    deps.db.insert(todoBoardMessage).values(inserted).run();

    const state = ensureTodoSwarmState(deps.db, {
      todoId: input.todoId,
      teamId: input.teamId,
      tier: 'L1',
      authorSessionId:
        input.senderKind === 'author'
          ? (input.sessionId ?? currentTodo.latestBuildId)
          : currentTodo.latestBuildId,
    });

    let nextStage: TodoSwarmStage = state.stage;
    let nextBounceRound = state.bounceRound;
    let nextVerifierSessionId = state.verifierSessionId;
    let nextAuthorSessionId = state.authorSessionId;

    if (input.senderKind === 'author' && input.sessionId) {
      nextAuthorSessionId = input.sessionId;
    }
    if (input.senderKind === 'verifier' && input.sessionId) {
      nextVerifierSessionId = input.sessionId;
    }

    if (input.senderKind === 'author' && statusTag === 'ready') {
      nextStage = 'verifying';
    } else if (input.senderKind === 'verifier' && statusTag === 'bounce') {
      nextBounceRound = state.bounceRound + 1;
      nextStage = nextBounceRound > state.maxBounceRounds ? 'escalated' : 'bounced';
    } else if (input.senderKind === 'verifier' && statusTag === 'done') {
      nextStage = 'approved';
    }

    deps.db
      .update(todoSwarmState)
      .set({
        stage: nextStage,
        bounceRound: nextBounceRound,
        authorSessionId: nextAuthorSessionId,
        verifierSessionId: nextVerifierSessionId,
        updatedAt: at,
      })
      .where(eq(todoSwarmState.todoId, input.todoId))
      .run();

    deps.db
      .update(todo)
      .set({ v: currentTodo.v + 1 })
      .where(eq(todo.id, input.todoId))
      .run();

    const updatedTodo =
      deps.db.select().from(todo).where(eq(todo.id, input.todoId)).get() ?? currentTodo;
    return {
      row: inserted,
      head: nextSeq,
      todoRow: updatedTodo,
      duplicate: false,
    };
  });

  const hydratedMessage = hydrateBoardMessages(deps.db, input.teamId, [txResult.row])[0];
  if (hydratedMessage === undefined) {
    throw new Error('failed to hydrate appended todo board message');
  }
  const summary = hydrateTodoSwarmSummaries(deps, [txResult.todoRow]).get(input.todoId) ?? {
    stage: 'authoring' as const,
    messageCount: 1,
    bounceRound: 0,
    maxBounceRounds: DEFAULT_MAX_SWARM_BOUNCE_ROUNDS,
    lastSeq: txResult.head,
    lastActivityAt: txResult.row.createdAt,
    verifierSessionId: null,
    members: [],
  };
  const members = summary.members ?? [];
  const parsedResponse = postTodoBoardMessageResponseSchema.parse({
    message: hydratedMessage,
    head: txResult.head,
    summary,
    members,
  });

  if (!txResult.duplicate && deps.hub !== undefined) {
    const streamEvent = todoBoardStreamEventSchema.parse({
      type: 'todo.board',
      teamId: input.teamId,
      todoId: input.todoId,
      message: parsedResponse.message,
      head: parsedResponse.head,
      summary: parsedResponse.summary,
      members: parsedResponse.members,
    });
    deps.hub.publish(input.teamId, () => streamEvent);
    const fullTodo = deps.readTodo ? deps.readTodo(input.todoId) : null;
    if (fullTodo !== null) {
      deps.hub.publishTodoDoc(input.teamId, fullTodo);
    }
  }

  return { ...parsedResponse, duplicate: txResult.duplicate };
}

export function latestBoardMessageFromSender(
  db: Db,
  todoId: string,
  senderKind: TodoBoardSenderKind,
  afterSeq = 0,
): BoardMessageRow | undefined {
  return db
    .select()
    .from(todoBoardMessage)
    .where(
      and(
        eq(todoBoardMessage.todoId, todoId),
        eq(todoBoardMessage.senderKind, senderKind),
        gt(todoBoardMessage.seq, afterSeq),
      ),
    )
    .orderBy(desc(todoBoardMessage.seq))
    .limit(1)
    .get();
}
