import { isEndedOarSessionStatus } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  type HandoffRoutingAction,
  handoffRoutingReceipt,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { insertMessageRow } from '../../runtime/conversations/transcript.js';
import type { ConversationStreamHub } from '../../system/events.js';
import { safeTaskLink } from '../coordinator/helpers.js';
import {
  findAllWorkerScopeCollisions,
  listActiveWorkerScopeLeases,
  normalizeScopeList,
  scopesOverlap,
} from './worker-scope-leases.js';

export type ScopeCollisionOption = 'steer_existing' | 'serialize_with_blocked_by' | 'narrow_scope';

export const DISPATCH_SCOPE_TOOL_PROPERTIES = {
  issueId: {
    type: 'string',
    description: 'Optional issue identifier for dispatch-time scope reservation.',
  },
  plannedScopes: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Repo-relative paths/prefixes this task will modify (e.g. ["src/auth"]). Pass concrete paths when known so disjoint tasks run in parallel; omitted or empty scopes serialize repo-wide on code projects, and overlapping active scopes return a structured collision with steer_existing / serialize_with_blocked_by / narrow_scope options.',
  },
  blockedBy: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Optional todo IDs that must finish before this task runs (serialized dependency; DAG cycle-checked). Pass colliding todo IDs when choosing serialize_with_blocked_by.',
  },
  handoffRequestId: {
    type: 'string',
    description:
      'Optional stable handoff request ID for at-most-once cross-task routing and origin delivery receipt.',
  },
  allowUnscoped: {
    type: 'boolean',
    description:
      'Optional opt-in (default false) to skip conservative repo-wide serialization when plannedScopes is omitted after verifying no active overlapping task exists.',
  },
} as const;

export const STEER_SCOPE_TOOL_PROPERTIES = {
  plannedScopes: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Optional repo-relative paths/prefixes this steer expands work into; re-checked against active worker scope leases.',
  },
  sourceTodoId: {
    type: 'string',
    description:
      'Optional originating todo ID when routing a cross-task handoff into this existing task; writes an idempotent delivery receipt back to the source thread.',
  },
  handoffRequestId: {
    type: 'string',
    description:
      'Optional stable handoff request ID for at-most-once cross-task routing and origin delivery receipt.',
  },
} as const;

export function parsePlannedScopesArg(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'plannedScopes must be an array of repo-relative path strings.');
  }
  const strings: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, 'plannedScopes entries must be strings.');
    }
    strings.push(item);
  }
  return normalizeScopeList(strings);
}

export function parseBlockedByArg(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'blockedBy must be an array of non-empty todo IDs.');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HttpError(400, 'blockedBy must contain non-empty todo ID strings.');
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Detect whether setting `candidateTodoId.blockedBy = proposedBlockedBy` would close a
 * dependency cycle in `todo.blockedBy` edges. Returns the cycle node path if a cycle exists.
 */
export function findBlockedByCycle(
  db: Db,
  teamId: string,
  candidateTodoId: string | null,
  proposedBlockedBy: readonly string[],
): readonly string[] | null {
  if (candidateTodoId === null || proposedBlockedBy.length === 0) return null;
  if (proposedBlockedBy.includes(candidateTodoId)) {
    return [candidateTodoId, candidateTodoId];
  }

  const rows = db
    .select({ id: todo.id, blockedBy: todo.blockedBy })
    .from(todo)
    .where(eq(todo.teamId, teamId))
    .all();

  const edges = new Map<string, readonly string[]>();
  for (const row of rows) {
    edges.set(row.id, Array.isArray(row.blockedBy) ? row.blockedBy : []);
  }
  edges.set(candidateTodoId, [...proposedBlockedBy]);

  const visited = new Set<string>();
  const dfs = (node: string, path: string[]): readonly string[] | null => {
    const deps = edges.get(node) ?? [];
    for (const next of deps) {
      if (next === candidateTodoId) return [...path, next];
      if (visited.has(next)) continue;
      visited.add(next);
      const found = dfs(next, [...path, next]);
      if (found !== null) return found;
    }
    return null;
  };

  for (const dep of proposedBlockedBy) {
    if (visited.has(dep)) continue;
    visited.add(dep);
    const cycle = dfs(dep, [candidateTodoId, dep]);
    if (cycle !== null) return cycle;
  }
  return null;
}

export function assertNoBlockedByCycle(
  db: Db,
  teamId: string,
  candidateTodoId: string | null,
  proposedBlockedBy: readonly string[],
): void {
  for (const depId of proposedBlockedBy) {
    const depRow = db
      .select({ id: todo.id })
      .from(todo)
      .where(and(eq(todo.id, depId), eq(todo.teamId, teamId)))
      .get();
    if (depRow === undefined) {
      throw notFound(`todo ${depId}`);
    }
  }
  const cycle = findBlockedByCycle(db, teamId, candidateTodoId, proposedBlockedBy);
  if (cycle !== null) {
    throw new HttpError(
      400,
      `blockedBy dependency cycle detected (${cycle.join(' -> ')}); refusing to persist a cycle.`,
    );
  }
}

export interface CollidingTaskDetail {
  readonly todoId: string | null;
  readonly sessionId: string;
  readonly title: string | null;
  readonly phase: string | null;
  readonly link: string | null;
  readonly steerable: boolean;
  readonly plannedScopes: readonly string[];
}

export interface ScopeCollisionPlan {
  readonly coveredByBlockedBy: boolean;
  readonly ok: false;
  readonly collision: true;
  readonly code: 'scope_collision';
  readonly repo: string;
  readonly collidingTodoIds: readonly string[];
  readonly blockerSessionIds: readonly string[];
  readonly overlappingScopes: readonly string[];
  readonly recommendedOption: ScopeCollisionOption;
  readonly options: readonly ScopeCollisionOption[];
  readonly blockedByCycleDiagnostic?: string;
  readonly collidingTasks: readonly CollidingTaskDetail[];
  readonly summary: string;
}

const ACTIVELY_BUILDING_PHASES: ReadonlySet<string> = new Set(['building', 'queued', 'planning']);

export function planScopeCollisionRouting(
  db: Db,
  teamId: string,
  input: {
    readonly candidateSessionId: string;
    readonly candidateTodoId?: string | null;
    readonly repo: string;
    readonly issueId?: string | null;
    readonly plannedScopes?: readonly string[];
    readonly readOnly?: boolean;
    readonly allowUnscoped?: boolean;
    readonly blockedBy?: readonly string[];
  },
): ScopeCollisionPlan | null {
  const collisions = findAllWorkerScopeCollisions(db, teamId, {
    sessionId: input.candidateSessionId,
    repo: input.repo,
    ...(input.issueId !== undefined ? { issueId: input.issueId } : {}),
    ...(input.plannedScopes !== undefined ? { plannedScopes: input.plannedScopes } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
    ...(input.allowUnscoped !== undefined ? { allowUnscoped: input.allowUnscoped } : {}),
  });
  if (collisions.length === 0) return null;

  const activeLeasesBySession = new Map(
    listActiveWorkerScopeLeases(db, teamId).map((lease) => [lease.sessionId, lease]),
  );

  const collidingTodoIds: string[] = [];
  const blockerSessionIds: string[] = [];
  const overlappingSet = new Set<string>();
  const collidingTasks: CollidingTaskDetail[] = [];

  for (const hit of collisions) {
    if (!blockerSessionIds.includes(hit.blockerSessionId)) {
      blockerSessionIds.push(hit.blockerSessionId);
    }
    if (hit.kind === 'scope') {
      for (const scope of hit.overlappingScopes) overlappingSet.add(scope);
    } else {
      overlappingSet.add(`issue:#${hit.issueId}`);
    }

    const lease = activeLeasesBySession.get(hit.blockerSessionId);
    const todoRow =
      (hit.blockerTodoId !== undefined && hit.blockerTodoId !== null
        ? db
            .select()
            .from(todo)
            .where(and(eq(todo.id, hit.blockerTodoId), eq(todo.teamId, teamId)))
            .get()
        : undefined) ??
      db
        .select()
        .from(todo)
        .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, hit.blockerSessionId)))
        .get();
    const sessionRow = db
      .select({ id: session.id, status: session.status })
      .from(session)
      .where(and(eq(session.id, hit.blockerSessionId), eq(session.teamId, teamId)))
      .get();

    if (todoRow !== undefined && !collidingTodoIds.includes(todoRow.id)) {
      collidingTodoIds.push(todoRow.id);
    }

    const steerable =
      todoRow !== undefined &&
      todoRow.archivedAt === null &&
      (sessionRow === undefined ||
        (sessionRow.status !== 'stopping' && !isEndedOarSessionStatus(sessionRow.status)));

    collidingTasks.push({
      todoId: todoRow?.id ?? null,
      sessionId: hit.blockerSessionId,
      title: todoRow?.title ?? null,
      phase: todoRow?.phase ?? null,
      link: todoRow !== undefined ? safeTaskLink({ id: todoRow.id, title: todoRow.title }) : null,
      steerable,
      plannedScopes: lease?.plannedScopes ?? [],
    });
  }

  const providedBlockedBy = new Set(input.blockedBy ?? []);
  const coveredByBlockedBy =
    collidingTodoIds.length > 0 && collidingTodoIds.every((id) => providedBlockedBy.has(id));

  const cycle =
    collidingTodoIds.length > 0
      ? findBlockedByCycle(db, teamId, input.candidateTodoId ?? null, collidingTodoIds)
      : null;
  const blockedByCycleDiagnostic =
    cycle !== null
      ? `Cannot serialize with blockedBy [${collidingTodoIds.join(', ')}]: would create dependency cycle (${cycle.join(' -> ')}).`
      : undefined;

  const canSerialize = collidingTodoIds.length > 0 && cycle === null;
  const singlePrimary = collidingTasks.length === 1 ? collidingTasks[0] : undefined;
  const candidateScopes = normalizeScopeList(input.plannedScopes);
  const heavyOverlap =
    singlePrimary?.steerable === true &&
    singlePrimary.phase !== null &&
    ACTIVELY_BUILDING_PHASES.has(singlePrimary.phase) &&
    (candidateScopes.length === 0 ||
      singlePrimary.plannedScopes.length === 0 ||
      candidateScopes.every((s) =>
        singlePrimary.plannedScopes.some((held) => scopesOverlap(s, held)),
      ));
  const anySteerable = collidingTasks.some((t) => t.steerable);

  const options: ScopeCollisionOption[] = [];
  if (heavyOverlap) {
    options.push('steer_existing');
    if (canSerialize) options.push('serialize_with_blocked_by');
    options.push('narrow_scope');
  } else {
    if (canSerialize) options.push('serialize_with_blocked_by');
    if (anySteerable) options.push('steer_existing');
    options.push('narrow_scope');
  }
  const recommendedOption: ScopeCollisionOption = options[0] ?? 'narrow_scope';
  const overlappingScopes = [...overlappingSet];

  const primaryRef =
    singlePrimary?.link ??
    (collidingTodoIds.length > 0
      ? collidingTodoIds.map((id) => `todo:${id}`).join(', ')
      : blockerSessionIds.join(', '));
  const scopeLabel = overlappingScopes.join(', ');
  const steerHint =
    singlePrimary?.todoId != null
      ? `steer_existing (call steer_task with todoId "${singlePrimary.todoId}")`
      : 'steer_existing';
  const serializeHint = canSerialize
    ? `serialize_with_blocked_by (re-call dispatch_task with blockedBy: ${JSON.stringify(collidingTodoIds)})`
    : (blockedByCycleDiagnostic ?? 'serialize_with_blocked_by unavailable');

  const summary =
    `Scope collision on ${scopeLabel} with active task ${primaryRef}. No parallel worker was started. ` +
    `Recommended: ${recommendedOption}. ` +
    `Options: ${steerHint}; ${serializeHint}; narrow_scope (specify disjoint plannedScopes).`;

  return {
    coveredByBlockedBy,
    ok: false,
    collision: true,
    code: 'scope_collision',
    repo: input.repo,
    collidingTodoIds,
    blockerSessionIds,
    overlappingScopes,
    recommendedOption,
    options,
    ...(blockedByCycleDiagnostic !== undefined ? { blockedByCycleDiagnostic } : {}),
    collidingTasks,
    summary,
  };
}

export type HandoffRoutingReceiptRow = typeof handoffRoutingReceipt.$inferSelect;

export function handoffReceiptClientMessageId(handoffRequestId: string): string {
  return `receipt:${handoffRequestId.trim()}`;
}

export function findHandoffRoutingReceipt(
  db: Db,
  teamId: string,
  handoffRequestId: string,
): HandoffRoutingReceiptRow | undefined {
  const clean = handoffRequestId.trim();
  if (clean === '') return undefined;
  return db
    .select()
    .from(handoffRoutingReceipt)
    .where(
      and(
        eq(handoffRoutingReceipt.teamId, teamId),
        eq(handoffRoutingReceipt.handoffRequestId, clean),
      ),
    )
    .get();
}

function withImmediateTx<T>(db: Db, fn: () => T): T {
  const sqlite = (db as { $client?: { inTransaction?: boolean } }).$client;
  if (sqlite?.inTransaction === true) return fn();
  return db.transaction(fn, { behavior: 'immediate' });
}

export function recordHandoffRoutingReceipt(
  deps: { readonly db: Db; readonly teamId: string; readonly convHub?: ConversationStreamHub },
  input: {
    readonly handoffRequestId: string;
    readonly action: HandoffRoutingAction;
    readonly sourceTodoId?: string | null;
    readonly targetTodoId: string;
    readonly targetSessionId?: string | null;
    readonly ownerMessageIds?: readonly string[];
    readonly now?: number;
  },
): { readonly created: boolean; readonly receipt: HandoffRoutingReceiptRow } {
  const cleanId = input.handoffRequestId.trim();
  if (cleanId === '') {
    throw new HttpError(400, 'handoffRequestId must be a non-empty string.');
  }
  const receiptClientId = handoffReceiptClientMessageId(cleanId);
  const createdAt = input.now ?? nowMs();

  return withImmediateTx(deps.db, () => {
    const inserted = deps.db
      .insert(handoffRoutingReceipt)
      .values({
        teamId: deps.teamId,
        handoffRequestId: cleanId,
        action: input.action,
        sourceTodoId: input.sourceTodoId ?? null,
        targetTodoId: input.targetTodoId,
        targetSessionId: input.targetSessionId ?? null,
        receiptClientMessageId: receiptClientId,
        receiptStatus: 'delivered',
        receiptMessageId: null,
        ownerMessageIds:
          input.ownerMessageIds !== undefined && input.ownerMessageIds.length > 0
            ? [...input.ownerMessageIds]
            : null,
        createdAt,
      })
      .onConflictDoNothing({
        target: [handoffRoutingReceipt.teamId, handoffRoutingReceipt.handoffRequestId],
      })
      .run();

    const created = inserted.changes === 1;
    if (created && input.sourceTodoId != null) {
      const sourceRow = deps.db
        .select({ id: todo.id, latestBuildId: todo.latestBuildId })
        .from(todo)
        .where(and(eq(todo.id, input.sourceTodoId), eq(todo.teamId, deps.teamId)))
        .get();
      const targetRow = deps.db
        .select({ id: todo.id, title: todo.title })
        .from(todo)
        .where(and(eq(todo.id, input.targetTodoId), eq(todo.teamId, deps.teamId)))
        .get();

      if (sourceRow !== undefined && targetRow !== undefined) {
        const conversationId = sourceRow.latestBuildId ?? sourceRow.id;
        const link = safeTaskLink({ id: targetRow.id, title: targetRow.title });
        const messageId = newRecordId();
        insertMessageRow(
          { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
          conversationId,
          {
            id: messageId,
            role: 'system',
            actor: 'Coordinator',
            content: {
              kind: 'handoff_receipt',
              handoffRequestId: cleanId,
              action: input.action,
              targetTodoId: targetRow.id,
              targetSessionId: input.targetSessionId ?? null,
              link,
              deliveryState: 'delivered',
              text: `Handoff routed via ${input.action} to ${link}.`,
            },
            createdAt,
          },
          undefined,
          receiptClientId,
        );
        deps.db
          .update(handoffRoutingReceipt)
          .set({ receiptMessageId: messageId })
          .where(
            and(
              eq(handoffRoutingReceipt.teamId, deps.teamId),
              eq(handoffRoutingReceipt.handoffRequestId, cleanId),
            ),
          )
          .run();
      }
    }

    const persisted = findHandoffRoutingReceipt(deps.db, deps.teamId, cleanId);
    if (persisted === undefined) {
      throw new Error(`handoff_routing_receipt missing after insert for ${cleanId}`);
    }
    return { created, receipt: persisted };
  });
}
