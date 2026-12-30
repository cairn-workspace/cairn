import { traceOwnerKindForRole } from '@cairn/oar-runtime';
import {
  imPlatformOfTranscriptRow,
  type RunStatus,
  type RunTrace,
  type RunTraceItem,
  runTracePath,
} from '@cairn/shared';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefTurnUsage, message, todo, tokenUsage } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { CHIEF_STOP_ROW_ID_PREFIX } from '../../services/coordinator/coordinator-turns.js';
import {
  resolveRunTarget,
  type TeamBuild,
  type TeamSession,
  type TeamThread,
} from './run-target.js';
import {
  assertVisibleRunTarget,
  firstLineOf,
  redactValue,
  sumRunUsage,
  textOfContent,
} from './run-timeline-shared.js';
import {
  askUserQuestionItem,
  assistantItems,
  CHIEF_ERROR_PREFIX,
  failureOf,
  linkedRunsForBuild,
  linkedRunsForCoordinator,
  linkedRunsForSession,
  metaOf,
  parentThreadOfTodo,
  relayCalls,
  systemItem,
  withPreviewBudget,
} from './run-trace-items.js';
import { buildStatus, listRuns, type RunListQuery } from './run-trace-list.js';
import {
  isQuotaFailure,
  type RunTraceEnvironment,
  readSessionStream,
  sessionErrorText,
  sessionRunStatus,
  streamTraceOf,
} from './run-trace-stream.js';
import { extractVerificationEvidence } from './verification-evidence.js';

export { listRuns, type RunListQuery, type RunTraceEnvironment };

function sessionsTrace(
  db: Db,
  teamId: string,
  owner: TeamSession,
  cap: boolean,
  env: RunTraceEnvironment | undefined,
): RunTrace {
  const { records, metadata } = readSessionStream(db, owner.id, env);
  const stream = streamTraceOf(records, cap);
  const task = db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, owner.id)))
    .orderBy(desc(todo.phaseAt), desc(todo.id))
    .get();
  const parent = task === undefined ? undefined : parentThreadOfTodo(db, teamId, task);
  const status = sessionRunStatus(owner, stream);
  const terminal = status !== 'running';
  const finishedAt = terminal ? (owner.closedAt ?? records.at(-1)?.at ?? owner.updatedAt) : null;
  const items = stream.items;
  const hadStreamPrompt = items.some((item) => item.kind === 'prompt');
  const fallbackPrompt = metadata?.prompt ?? task?.spec ?? null;
  if (!hadStreamPrompt && fallbackPrompt !== null && fallbackPrompt.trim() !== '') {
    items.unshift({
      kind: 'prompt',
      id: `${owner.id}:dispatch-prompt`,
      at: owner.createdAt,
      text: fallbackPrompt.trim(),
    });
  }
  if (status === 'failed' || status === 'quota') {
    if (!items.some((item) => item.kind === 'error')) {
      const text =
        stream.lastErrorText ??
        sessionErrorText(db, owner.id) ??
        stream.lastStallText ??
        (status === 'quota' ? 'quota: quota exhausted' : 'runtime_exited: session failed');
      items.push({
        kind: 'error',
        id: `${owner.id}:session-error`,
        at: finishedAt ?? owner.updatedAt,
        text,
      });
    }
  }
  const promptItems = items
    .filter((item): item is Extract<RunTraceItem, { kind: 'prompt' }> => item.kind === 'prompt')
    .map((item) => item.text);
  const promptParts =
    promptItems.length > 0 ? promptItems : fallbackPrompt === null ? [] : [fallbackPrompt];
  const promptSource = hadStreamPrompt
    ? ('stream' as const)
    : metadata?.prompt !== undefined
      ? ('dispatch' as const)
      : task?.spec !== undefined && task.spec !== ''
        ? ('todo' as const)
        : undefined;
  const finalItems = cap ? withPreviewBudget(items) : items;
  const title = task === undefined ? null : `#${task.seqNum} ${task.title}`;
  const failure =
    status === 'failed' || status === 'quota'
      ? (failureOf(finalItems) ?? {
          text:
            stream.lastErrorText ??
            stream.lastStallText ??
            (status === 'quota' ? 'quota: quota exhausted' : 'runtime_exited: session failed'),
          itemId: null,
        })
      : null;
  const traceModels = [...stream.models];
  const dispatchedModel = metadata?.model?.trim() ?? '';
  if (dispatchedModel !== '' && !traceModels.includes(dispatchedModel)) {
    traceModels.push(dispatchedModel);
  }
  const verification = extractVerificationEvidence(records);
  const fallbackTitle = promptParts[0] === undefined ? '' : firstLineOf(promptParts[0]);
  return {
    kind: traceOwnerKindForRole(owner.kind),
    id: owner.id,
    runPath: runTracePath(owner.id),
    title: title ?? (fallbackTitle !== '' ? fallbackTitle : owner.id),
    threadId: parent?.id ?? null,
    todoId: task?.id ?? null,
    status,
    quiet: false,
    startedAt: owner.createdAt,
    finishedAt,
    runEpoch: records.reduce((max, record) => Math.max(max, record.runEpoch), owner.runEpoch),
    models: traceModels,
    usage: stream.usage,
    failure,
    promptMeta: metaOf(finalItems, promptParts, {
      ...(promptSource === undefined ? {} : { promptSource }),
      ...(metadata?.appendSystemPrompt === undefined
        ? {}
        : { appendSystemPrompt: metadata.appendSystemPrompt }),
      ...(metadata?.projectInstructions === undefined
        ? {}
        : { projectInstructions: metadata.projectInstructions }),
      runEpoch: records.reduce((max, record) => Math.max(max, record.runEpoch), owner.runEpoch),
      recordCount: records.length,
    }),
    linkedRuns: linkedRunsForSession(db, teamId, task),
    ...(verification === undefined ? {} : { verification }),
    items: finalItems,
  };
}

function coordinatorTrace(db: Db, teamId: string, thread: TeamThread, cap: boolean): RunTrace {
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, thread.id))
    .orderBy(asc(chiefMessage.createdAt), asc(sql`rowid`))
    .all();
  const items: RunTraceItem[] = [];
  for (const row of rows) {
    if (row.role === 'user') {
      const text = textOfContent(row.content);
      if (text === '') continue;
      const channel = imPlatformOfTranscriptRow(row.id);
      const isFirst = !items.some((item) => item.kind === 'user' || item.kind === 'prompt');
      items.push({
        kind: isFirst ? 'prompt' : 'user',
        id: row.id,
        at: row.createdAt,
        text,
        ...(channel === null ? {} : { channel }),
      });
      continue;
    }
    if (row.role === 'system') {
      const item = systemItem(row);
      if (item !== null) items.push(item);
      continue;
    }
    const question = askUserQuestionItem(row);
    if (question !== null) {
      items.push(question);
      continue;
    }
    items.push(...assistantItems(row, cap));
  }
  items.sort((a, b) => a.at - b.at);
  const usageRows = db
    .select({
      model: chiefTurnUsage.model,
      input: chiefTurnUsage.input,
      output: chiefTurnUsage.output,
      cacheRead: chiefTurnUsage.cacheRead,
      cacheWrite: chiefTurnUsage.cacheWrite,
      contextTokens: chiefTurnUsage.contextTokens,
      contextWindow: chiefTurnUsage.contextWindow,
    })
    .from(chiefTurnUsage)
    .where(eq(chiefTurnUsage.threadId, thread.id))
    .all();
  const last = rows.at(-1);
  const lastError = items.findLast((item) => item.kind === 'error');
  let status: RunStatus = thread.activeRun !== null ? 'running' : 'done';
  if (thread.activeRun === null && last !== undefined) {
    if (last.id.startsWith(CHIEF_ERROR_PREFIX)) {
      const errorText = lastError?.kind === 'error' ? lastError.text : null;
      status = isQuotaFailure(errorText, null) ? 'quota' : 'failed';
    } else if (last.id.startsWith(CHIEF_STOP_ROW_ID_PREFIX)) {
      status = 'stopped';
    }
  }
  const finishedAt = status === 'running' ? null : thread.updatedAt;
  const finalItems = cap ? withPreviewBudget(items) : items;
  const promptItems = finalItems
    .filter((item): item is Extract<RunTraceItem, { kind: 'prompt' }> => item.kind === 'prompt')
    .map((item) => item.text);
  return {
    kind: 'coordinator',
    id: thread.id,
    runPath: runTracePath(thread.id),
    title: thread.title,
    threadId: thread.id,
    todoId: null,
    status,
    quiet: false,
    startedAt: rows[0]?.createdAt ?? thread.createdAt,
    finishedAt,
    runEpoch: 1,
    models: [
      ...new Set([
        ...usageRows.map((row) => row.model),
        ...finalItems.flatMap((item) =>
          item.kind === 'model' && item.model !== null ? [item.model] : [],
        ),
      ]),
    ],
    usage: sumRunUsage(
      usageRows.map((row) => ({
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        ...(row.contextTokens === null ? {} : { contextTokens: row.contextTokens }),
        ...(row.contextWindow === null ? {} : { contextWindow: row.contextWindow }),
      })),
    ),
    failure: status === 'failed' || status === 'quota' ? failureOf(finalItems) : null,
    promptMeta: metaOf(finalItems, promptItems, {
      promptSource: 'thread',
      runEpoch: 1,
      recordCount: rows.length,
    }),
    linkedRuns: linkedRunsForCoordinator(db, teamId, thread),
    items: finalItems,
  };
}

function buildTrace(db: Db, teamId: string, owner: TeamBuild, capResults: boolean): RunTrace {
  const rows = db
    .select({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(eq(message.conversationId, owner.id))
    .orderBy(asc(message.createdAt), asc(sql`rowid`))
    .all();
  const relays = relayCalls(rows);
  const items: RunTraceItem[] = [];
  const toolIds = new Map<string, string>();
  for (const m of rows) {
    if (relays.has(m.id)) continue;
    const content = m.content as { kind?: string; call?: { id?: string } } | null;
    if (content?.kind === 'toolcall' && typeof content.call?.id === 'string')
      toolIds.set(content.call.id, m.id);
  }
  for (const m of rows) {
    if (relays.has(m.id)) continue;
    if (m.role === 'user') {
      items.push({
        kind: 'user',
        id: m.id,
        at: m.createdAt,
        text: textOfContent(m.content),
      });
      continue;
    }
    if (m.role === 'system') {
      const item = systemItem(m);
      if (item !== null) items.push(item);
      continue;
    }
    const projected = assistantItems(m, capResults);
    const content = m.content as { call?: { parent?: string } } | null;
    const parentId = content?.call?.parent ? toolIds.get(content.call.parent) : undefined;
    if (parentId && projected[0]?.kind === 'tool') projected[0].parentId = parentId;
    items.push(...projected);
  }
  if (owner.errorMessage !== null && owner.errorMessage.trim() !== '')
    items.push({
      kind: 'error',
      id: `build-error-${owner.id}`,
      at: owner.createdAt,
      text: owner.errorMessage,
    });
  items.sort((a, b) => a.at - b.at);
  const usage = db
    .select({
      model: tokenUsage.model,
      input: tokenUsage.input,
      output: tokenUsage.output,
      cacheRead: tokenUsage.cacheRead,
      cacheWrite: tokenUsage.cacheWrite,
    })
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, owner.id))
    .all();
  const status = buildStatus(owner);
  const finalItems = capResults ? withPreviewBudget(items) : items;
  const promptItems = items
    .filter((i): i is Extract<RunTraceItem, { kind: 'prompt' }> => i.kind === 'prompt')
    .map((i) => i.text);
  return {
    kind: 'task',
    id: owner.id,
    runPath: runTracePath(owner.id),
    title: `#${owner.seqNum} ${owner.title}`,
    threadId: null,
    todoId: owner.todoId,
    status,
    quiet: false,
    startedAt: owner.createdAt,
    finishedAt: null,
    models: [
      ...new Set([
        ...usage.map((u) => u.model),
        ...items.flatMap((i) => (i.kind === 'model' && i.model ? [i.model] : [])),
      ]),
    ],
    usage: sumRunUsage(usage),
    failure: failureOf(items),
    promptMeta: metaOf(finalItems, promptItems),
    linkedRuns: linkedRunsForBuild(db, teamId, owner),
    items: finalItems,
  };
}

export function readRunTrace(
  db: Db,
  teamId: string,
  id: string,
  full: boolean,
  env?: RunTraceEnvironment,
): RunTrace {
  const target = resolveRunTarget(db, teamId, id);
  assertVisibleRunTarget(target, id);
  const trace =
    target.kind === 'thread'
      ? coordinatorTrace(db, teamId, target.thread, !full)
      : target.kind === 'turn'
        ? {
            ...coordinatorTrace(db, teamId, target.thread, !full),
            id: target.stepId,
            runPath: runTracePath(target.stepId),
          }
        : target.kind === 'session'
          ? sessionsTrace(db, teamId, target.session, !full, env)
          : target.kind === 'build'
            ? buildTrace(db, teamId, target.build, !full)
            : null;
  if (trace === null) throw new HttpError(404, `run ${id}`);
  return redactValue(trace);
}
