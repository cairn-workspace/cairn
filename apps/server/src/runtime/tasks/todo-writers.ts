import type { Phase } from '@cairn/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { assertPhaseTransition } from './phase.js';

export type WriteTodoPhaseTarget =
  | { readonly todoId: string; readonly allowedFromPhases?: readonly Phase[] }
  | { readonly latestBuildId: string; readonly allowedFromPhases?: readonly Phase[] };

export interface WriteTodoPhaseParams {
  readonly target: WriteTodoPhaseTarget;
  readonly phase: Phase;
  readonly phaseAt?: number;
  readonly lastRunAt?: number;
  readonly latestBuildId?: string | null;
  readonly hasChanges?: boolean;
  readonly expectedVersion?: number;
  readonly nextVersion?: number;
  readonly incrementVersion?: boolean;
  readonly extra?: Partial<typeof todo.$inferInsert>;
}

export function writeTodoPhase(db: Db, params: WriteTodoPhaseParams): number {
  const at = params.phaseAt ?? nowMs();
  const whereParts = [
    'todoId' in params.target
      ? eq(todo.id, params.target.todoId)
      : eq(todo.latestBuildId, params.target.latestBuildId),
  ];
  if (params.expectedVersion !== undefined) {
    whereParts.push(eq(todo.v, params.expectedVersion));
  }
  if (params.target.allowedFromPhases !== undefined) {
    if (params.target.allowedFromPhases.length === 0) return 0;
    whereParts.push(inArray(todo.phase, [...params.target.allowedFromPhases]));
  }
  const versionPatch =
    params.nextVersion !== undefined
      ? { v: params.nextVersion }
      : params.incrementVersion === false
        ? {}
        : { v: sql`${todo.v} + 1` };
  return db
    .update(todo)
    .set({
      ...params.extra,
      phase: params.phase,
      phaseAt: at,
      ...(params.lastRunAt !== undefined ? { lastRunAt: params.lastRunAt } : {}),
      ...(params.latestBuildId !== undefined ? { latestBuildId: params.latestBuildId } : {}),
      ...(params.hasChanges !== undefined ? { hasChanges: params.hasChanges } : {}),
      ...versionPatch,
    })
    .where(whereParts.length === 1 ? whereParts[0] : and(...whereParts))
    .run().changes;
}

export function deleteTodosByIds(db: Db, ids: readonly string[]): number {
  if (ids.length === 0) return 0;
  return db
    .delete(todo)
    .where(inArray(todo.id, [...ids]))
    .run().changes;
}

export interface TransitionTodoPhaseParams {
  readonly todoId: string;
  readonly from: Phase;
  readonly to: Phase;
  readonly cause?: 'stop';
  readonly expectedVersion?: number;
  readonly phaseAt?: number;
  readonly lastRunAt?: number;
  readonly latestBuildId?: string | null;
  readonly hasChanges?: boolean;
  readonly extra?: Partial<typeof todo.$inferInsert>;
}

export function transitionTodoPhase(
  db: Db,
  params: TransitionTodoPhaseParams,
): { readonly changed: boolean; readonly changes: number } {
  assertPhaseTransition(params.from, params.to, params.cause);
  const changes = writeTodoPhase(db, {
    target: { todoId: params.todoId, allowedFromPhases: [params.from] },
    phase: params.to,
    ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
    ...(params.phaseAt !== undefined ? { phaseAt: params.phaseAt } : {}),
    ...(params.lastRunAt !== undefined ? { lastRunAt: params.lastRunAt } : {}),
    ...(params.latestBuildId !== undefined ? { latestBuildId: params.latestBuildId } : {}),
    ...(params.hasChanges !== undefined ? { hasChanges: params.hasChanges } : {}),
    ...(params.extra !== undefined ? { extra: params.extra } : {}),
  });
  return { changed: changes > 0, changes };
}
