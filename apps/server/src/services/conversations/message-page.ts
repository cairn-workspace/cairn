import {
  type AgentTodoItem,
  agentTodoOfContent,
  QUICK_REPLIES_ROW_ID_PREFIX,
  quickRepliesRowId,
  transcriptPromptRowId,
} from '@cairn/shared';
import { and, desc, eq, gt, inArray, lt, lte, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, coordinatorInput, message } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { parseChiefTrigger } from '../coordinator/service.js';
import { quietChiefMessageSql, quietScheduledTurns } from '../schedules/schedules.js';

export interface MessagePageQuery {
  before?: string;
  limit: number;
  hasExplicitLimit?: boolean;
  projectId?: string;
}

type PagedTable = typeof chiefMessage | typeof message;

function ownerColumn(table: PagedTable) {
  return table === chiefMessage ? chiefMessage.threadId : message.conversationId;
}

function earlierThan(db: Db, table: PagedTable, ownerId: string, messageId: string): SQL {
  const owner = ownerColumn(table);
  const cursor = db
    .select({ createdAt: table.createdAt, rowid: sql<number>`rowid` })
    .from(table)
    .where(and(eq(table.id, messageId), eq(owner, ownerId)))
    .get();
  if (!cursor) throw new HttpError(404, `message ${messageId}`);
  return or(
    lt(table.createdAt, cursor.createdAt),
    and(eq(table.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
  ) as SQL;
}

function chiefMessagesWithTurnBoundaries(
  db: Db,
  threadId: string,
  messages: (typeof chiefMessage.$inferSelect)[],
  query: MessagePageQuery,
): (typeof chiefMessage.$inferSelect)[] {
  const first = messages[0];
  const last = messages.at(-1);
  if (first === undefined || last === undefined) return messages;
  const ceiling =
    query.before === undefined
      ? last.createdAt
      : (db
          .select({ createdAt: chiefMessage.createdAt })
          .from(chiefMessage)
          .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.id, query.before)))
          .get()?.createdAt ?? last.createdAt);
  const rangeTurns = db
    .select({
      id: coordinatorInput.stepId,
      createdAt: coordinatorInput.createdAt,
      content: coordinatorInput.content,
      state: coordinatorInput.state,
    })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        eq(coordinatorInput.kind, 'initial'),
        gt(coordinatorInput.createdAt, first.createdAt),
        query.before === undefined
          ? or(lte(coordinatorInput.createdAt, ceiling), eq(coordinatorInput.state, 'pending'))
          : lte(coordinatorInput.createdAt, ceiling),
      ),
    )
    .all();
  const candidateStepIds = candidateStepIdsFor(messages);
  const matchedEarlierTurns: typeof rangeTurns = [];
  const stepIdChunk = 500;
  for (let offset = 0; offset < candidateStepIds.length; offset += stepIdChunk) {
    const chunk = candidateStepIds.slice(offset, offset + stepIdChunk);
    const matched = db
      .select({
        id: coordinatorInput.stepId,
        threadId: coordinatorInput.threadId,
        createdAt: coordinatorInput.createdAt,
        content: coordinatorInput.content,
        state: coordinatorInput.state,
      })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.kind, 'initial'), inArray(coordinatorInput.stepId, chunk)))
      .all();
    for (const row of matched) {
      if (
        row.threadId === threadId &&
        row.createdAt <= first.createdAt &&
        (row.createdAt <= ceiling || (query.before === undefined && row.state === 'pending')) &&
        messages.some((msg) => writtenDuringTurn(msg.id, row.id))
      ) {
        matchedEarlierTurns.push({
          id: row.id,
          createdAt: row.createdAt,
          content: row.content,
          state: row.state,
        });
      }
    }
  }
  const boundedTurns = [...rangeTurns, ...matchedEarlierTurns];
  if (boundedTurns.length === 0) return messages;
  const present = new Set(
    db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          inArray(
            chiefMessage.id,
            boundedTurns.flatMap((turn) => [turn.id, transcriptPromptRowId(turn.id)]),
          ),
        ),
      )
      .all()
      .map((row) => row.id),
  );
  const threadProjectId =
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get()?.projectId ?? null;
  const boundaryStepIds = new Map<string, string>();
  const boundaries = boundedTurns.flatMap((turn) => {
    const id = transcriptPromptRowId(turn.id);
    if (
      parseChiefTrigger(turn.content) !== 'user' ||
      present.has(id) ||
      present.has(turn.id) ||
      (query.projectId !== undefined && threadProjectId !== query.projectId)
    ) {
      return [];
    }
    boundaryStepIds.set(id, turn.id);
    return [
      {
        id,
        threadId,
        role: 'system' as const,
        content: '',
        createdAt: turn.createdAt,
        projectId: threadProjectId,
        delivery: null,
        origin: null,
        typedAt: null,
        sentByAgent: null,
        clientMessageId: null,
        fileSource: null,
      },
    ];
  });
  return [...messages, ...boundaries].sort((a, b) => {
    const chronological = a.createdAt - b.createdAt;
    if (chronological !== 0) return chronological;
    const aStepId = boundaryStepIds.get(a.id);
    const bStepId = boundaryStepIds.get(b.id);
    if (aStepId !== undefined && bStepId === undefined) {
      return writtenDuringTurn(b.id, aStepId) ? -1 : 1;
    }
    if (bStepId !== undefined && aStepId === undefined) {
      return writtenDuringTurn(a.id, bStepId) ? 1 : -1;
    }
    return 0;
  });
}

function candidateStepIdsFor(messages: readonly { id: string }[]): string[] {
  const ids = new Set<string>();
  for (const row of messages) {
    if (row.id.startsWith(QUICK_REPLIES_ROW_ID_PREFIX)) {
      const stepId = row.id.slice(QUICK_REPLIES_ROW_ID_PREFIX.length);
      if (stepId !== '') ids.add(stepId);
    }
    let idx = row.id.indexOf('-');
    while (idx !== -1) {
      if (idx > 0) ids.add(row.id.slice(0, idx));
      idx = row.id.indexOf('-', idx + 1);
    }
  }
  return [...ids];
}

function writtenDuringTurn(messageId: string, stepId: string): boolean {
  return messageId.startsWith(`${stepId}-`) || messageId === quickRepliesRowId(stepId);
}

const TARGET_VISIBLE_TURNS = 25;
const SCAN_BATCH_ROWS = 800;
const MAX_SCAN_ROWS = 6000;

export function newestMessagePage<T extends PagedTable>(
  db: Db,
  table: T,
  ownerId: string,
  query: MessagePageQuery,
  filter?: SQL,
) {
  const quietSql =
    table === chiefMessage ? quietChiefMessageSql(quietScheduledTurns(db, ownerId)) : undefined;
  const whereClause = and(
    eq(ownerColumn(table), ownerId),
    filter,
    quietSql,
    query.before !== undefined ? earlierThan(db, table, ownerId, query.before) : undefined,
  );
  const hasExplicitLimit = query.hasExplicitLimit === true;
  if (hasExplicitLimit) {
    const rows = db
      .select()
      .from(table as PagedTable)
      .where(whereClause)
      .orderBy(desc(table.createdAt), sql`rowid desc`)
      .limit(query.limit + 1)
      .all() as T['$inferSelect'][];
    const hasEarlier = rows.length > query.limit;
    const slice = hasEarlier ? rows.slice(0, query.limit) : rows;
    const messages = slice.reverse();
    return {
      messages:
        table === chiefMessage
          ? (chiefMessagesWithTurnBoundaries(
              db,
              ownerId,
              messages as (typeof chiefMessage.$inferSelect)[],
              query,
            ) as T['$inferSelect'][])
          : messages,
      hasEarlier,
    };
  }

  const collected: T['$inferSelect'][] = [];
  let slice: T['$inferSelect'][] = [];
  let hasEarlier = false;

  while (collected.length < MAX_SCAN_ROWS) {
    const batch = db
      .select()
      .from(table as PagedTable)
      .where(whereClause)
      .orderBy(desc(table.createdAt), sql`rowid desc`)
      .limit(SCAN_BATCH_ROWS + 1)
      .offset(collected.length)
      .all() as T['$inferSelect'][];

    const hasMoreInDb = batch.length > SCAN_BATCH_ROWS;
    const pageRows = hasMoreInDb ? batch.slice(0, SCAN_BATCH_ROWS) : batch;
    collected.push(...pageRows);

    let userTurns = 0;
    let cutIdx = -1;
    for (let i = 0; i < collected.length; i += 1) {
      if (collected[i]?.role === 'user') {
        userTurns += 1;
      }
      if (i + 1 >= query.limit && userTurns >= TARGET_VISIBLE_TURNS) {
        cutIdx = i;
        break;
      }
    }

    if (cutIdx >= 0) {
      slice = collected.slice(0, cutIdx + 1);
      hasEarlier = cutIdx + 1 < collected.length || hasMoreInDb;
      break;
    }

    if (!hasMoreInDb || collected.length >= MAX_SCAN_ROWS) {
      slice = collected;
      hasEarlier = hasMoreInDb;
      break;
    }
  }

  const messages = slice.reverse();
  return {
    messages:
      table === chiefMessage
        ? (chiefMessagesWithTurnBoundaries(
            db,
            ownerId,
            messages as (typeof chiefMessage.$inferSelect)[],
            query,
          ) as T['$inferSelect'][])
        : messages,
    hasEarlier,
  };
}

const TODO_SCAN_BATCH = 50;
const TODO_SCAN_MAX_BATCHES = 10;

const AGENT_TODO_CANDIDATE_SQL = sql`(
  instr(CAST(${message.content} AS TEXT), '"toolcall"') > 0
  OR instr(CAST(${message.content} AS TEXT), '[ ]') > 0
  OR instr(CAST(${message.content} AS TEXT), '[x]') > 0
  OR instr(CAST(${message.content} AS TEXT), '[X]') > 0
  OR instr(CAST(${message.content} AS TEXT), '[~]') > 0
  OR instr(CAST(${message.content} AS TEXT), '[/]') > 0
)`;

export function latestAgentTodo(db: Db, conversationId: string): AgentTodoItem[] | null {
  let cursorCreatedAt: number | null = null;
  let cursorRowid: number | null = null;
  for (let batch = 0; batch < TODO_SCAN_MAX_BATCHES; batch += 1) {
    const cursorClause: SQL | undefined =
      cursorCreatedAt !== null && cursorRowid !== null
        ? or(
            lt(message.createdAt, cursorCreatedAt),
            and(eq(message.createdAt, cursorCreatedAt), sql`rowid < ${cursorRowid}`),
          )
        : undefined;
    const rows: Array<{ content: unknown; createdAt: number; rowid: number }> = db
      .select({
        content: message.content,
        createdAt: message.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          eq(message.role, 'assistant'),
          AGENT_TODO_CANDIDATE_SQL,
          cursorClause,
        ),
      )
      .orderBy(desc(message.createdAt), sql`rowid desc`)
      .limit(TODO_SCAN_BATCH)
      .all();
    for (const row of rows) {
      const items = agentTodoOfContent(row.content);
      if (items !== null) return items;
    }
    if (rows.length < TODO_SCAN_BATCH) return null;
    const last = rows.at(-1);
    if (last === undefined) return null;
    cursorCreatedAt = last.createdAt;
    cursorRowid = last.rowid;
  }
  return null;
}
