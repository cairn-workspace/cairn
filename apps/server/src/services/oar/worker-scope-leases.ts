import { isEndedOarSessionStatus, isEndedPhase } from '@cairn/shared';
import { and, asc, eq, isNull, notInArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { project, session, todo, workerScopeLease, workerScopeWait } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';

export interface WorkerScopeLease {
  readonly sessionId: string;
  readonly teamId: string;
  readonly todoId: string | null;
  readonly repo: string;
  readonly issueId: string | null;
  readonly plannedScopes: readonly string[];
  readonly touchedFiles: readonly string[];
  readonly acquiredAt: number;
}

export interface PendingWorkerScopeWait {
  readonly sessionId: string;
  readonly teamId: string;
  readonly blockerSessionId: string;
  readonly projectId: string;
  readonly issueId: string | null;
  readonly plannedScopes: readonly string[] | null;
  readonly preferredMachineId: string | null;
  readonly createdAt: number;
}

export type WorkerScopeCollision =
  | {
      readonly kind: 'issue';
      readonly blockerSessionId: string;
      readonly blockerTodoId?: string | null;
      readonly repo: string;
      readonly issueId: string;
    }
  | {
      readonly kind: 'scope';
      readonly blockerSessionId: string;
      readonly blockerTodoId?: string | null;
      readonly repo: string;
      readonly overlappingScopes: readonly string[];
    };

export type AcquireWorkerScopeLeaseResult =
  | { readonly acquired: true; readonly lease: WorkerScopeLease }
  | { readonly acquired: false; readonly conflict: WorkerScopeCollision };

export interface TouchedFileOverlapAlert {
  readonly repo: string;
  readonly sessionId: string;
  readonly otherSessionId: string;
  readonly overlappingFiles: readonly string[];
  readonly detectedAt: number;
}

export interface WorkerScopeCandidateInput {
  readonly sessionId: string;
  readonly repo: string;
  readonly issueId?: string | null;
  readonly plannedScopes?: readonly string[];
  readonly readOnly?: boolean;
  readonly output?: string | null;
  readonly mode?: string | null;
  readonly allowUnscoped?: boolean;
}

export interface AcquireWorkerScopeLeaseInput extends WorkerScopeCandidateInput {
  readonly teamId: string;
  readonly todoId?: string | null;
  readonly preferredMachineId?: string | null;
  readonly parkOnCollision?: boolean;
  readonly mergeExistingScopes?: boolean;
  readonly now?: number;
}

export interface StartupScopeReconcileResult {
  readonly releasedSessionIds: readonly string[];
  readonly cleanedWaitSessionIds: readonly string[];
  readonly unblockedSessionIds: readonly string[];
  readonly unleasedActiveSessionIds: readonly string[];
}

export function isReadOnlyScopeTask(input: {
  readonly readOnly?: boolean | undefined;
  readonly output?: string | null | undefined;
  readonly mode?: string | null | undefined;
}): boolean {
  if (input.readOnly === true) return true;
  if (input.mode === 'lookup') return true;
  if (input.output !== undefined && input.output !== null && input.output !== 'code') return true;
  return false;
}

export function normalizeScopePath(raw: string): string {
  const replaced = raw.trim().replaceAll('\\', '/');
  if (replaced === '') return '';

  const rawSegments = replaced.split('/');
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new HttpError(
        400,
        `Invalid scope path "${raw}": ".." path traversal segments are not allowed.`,
      );
    }
    cleanSegments.push(segment);
  }
  while (
    cleanSegments.length > 0 &&
    (cleanSegments[cleanSegments.length - 1] === '**' ||
      cleanSegments[cleanSegments.length - 1] === '*')
  ) {
    cleanSegments.pop();
  }
  return cleanSegments.join('/');
}

function normalizeRepo(repo: string): string {
  return repo.trim().toLowerCase();
}

function normalizeIssueId(issueId: string | null | undefined): string | null {
  const trimmed = (issueId?.trim() ?? '').replace(/^#+/, '').trim();
  return trimmed === '' ? null : trimmed;
}

export function normalizeScopeList(scopes: readonly string[] | undefined): string[] {
  if (scopes === undefined) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of scopes) {
    const clean = normalizeScopePath(raw);
    if (clean === '' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function scopesOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeScopePath(aRaw);
  const b = normalizeScopePath(bRaw);
  if (a === '' || b === '') return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function toReadonlyLease(row: typeof workerScopeLease.$inferSelect): WorkerScopeLease {
  return {
    sessionId: row.sessionId,
    teamId: row.teamId,
    todoId: row.todoId ?? null,
    repo: row.repo,
    issueId: row.issueId ?? null,
    plannedScopes: row.plannedScopes,
    touchedFiles: row.touchedFiles,
    acquiredAt: row.acquiredAt,
  };
}

function toPendingWait(row: typeof workerScopeWait.$inferSelect): PendingWorkerScopeWait {
  return {
    sessionId: row.sessionId,
    teamId: row.teamId,
    blockerSessionId: row.blockerSessionId,
    projectId: row.projectId,
    issueId: row.issueId ?? null,
    plannedScopes: row.plannedScopes ?? null,
    preferredMachineId: row.preferredMachineId ?? null,
    createdAt: row.createdAt,
  };
}

function collisionAgainstLease(
  lease: typeof workerScopeLease.$inferSelect,
  input: {
    readonly issueId: string | null;
    readonly candidateScopes: readonly string[];
    readonly allowUnscoped: boolean;
  },
): WorkerScopeCollision | null {
  if (input.issueId !== null && lease.issueId !== null && lease.issueId === input.issueId) {
    return {
      kind: 'issue',
      blockerSessionId: lease.sessionId,
      ...(lease.todoId !== null ? { blockerTodoId: lease.todoId } : {}),
      repo: lease.repo,
      issueId: input.issueId,
    };
  }

  const candidateIsRepoWide = input.candidateScopes.length === 0;
  if (candidateIsRepoWide && input.allowUnscoped) return null;

  const heldScopes = [...lease.plannedScopes, ...lease.touchedFiles];
  const leaseIsRepoWide = lease.plannedScopes.length === 0;

  if (candidateIsRepoWide) {
    return {
      kind: 'scope',
      blockerSessionId: lease.sessionId,
      ...(lease.todoId !== null ? { blockerTodoId: lease.todoId } : {}),
      repo: lease.repo,
      overlappingScopes: heldScopes.length > 0 ? heldScopes : ['*'],
    };
  }

  if (leaseIsRepoWide) {
    return {
      kind: 'scope',
      blockerSessionId: lease.sessionId,
      ...(lease.todoId !== null ? { blockerTodoId: lease.todoId } : {}),
      repo: lease.repo,
      overlappingScopes: [...input.candidateScopes],
    };
  }

  const overlapping = input.candidateScopes.filter((scope) =>
    heldScopes.some((held) => scopesOverlap(scope, held)),
  );
  if (overlapping.length > 0) {
    return {
      kind: 'scope',
      blockerSessionId: lease.sessionId,
      ...(lease.todoId !== null ? { blockerTodoId: lease.todoId } : {}),
      repo: lease.repo,
      overlappingScopes: overlapping,
    };
  }

  return null;
}

function queryActiveLeasesForRepo(db: Db, teamId: string, repoKey: string) {
  return db
    .select()
    .from(workerScopeLease)
    .where(
      and(
        eq(workerScopeLease.teamId, teamId),
        eq(workerScopeLease.repoKey, repoKey),
        isNull(workerScopeLease.releasedAt),
      ),
    )
    .orderBy(asc(workerScopeLease.acquiredAt), asc(workerScopeLease.sessionId))
    .all();
}

export function findAllWorkerScopeCollisions(
  db: Db,
  teamId: string,
  candidate: WorkerScopeCandidateInput,
): readonly WorkerScopeCollision[] {
  const repoKey = normalizeRepo(candidate.repo);
  if (repoKey === '') return [];
  const candidateScopes = normalizeScopeList(candidate.plannedScopes);
  if (isReadOnlyScopeTask(candidate)) return [];

  const issueId = normalizeIssueId(candidate.issueId);
  const allowUnscoped = candidate.allowUnscoped === true;
  const activeLeases = queryActiveLeasesForRepo(db, teamId, repoKey);
  const collisions: WorkerScopeCollision[] = [];

  for (const lease of activeLeases) {
    if (lease.sessionId === candidate.sessionId) continue;
    const hit = collisionAgainstLease(lease, { issueId, candidateScopes, allowUnscoped });
    if (hit !== null) collisions.push(hit);
  }
  return collisions;
}

export function findWorkerScopeCollision(
  db: Db,
  teamId: string,
  candidate: WorkerScopeCandidateInput,
): WorkerScopeCollision | null {
  return findAllWorkerScopeCollisions(db, teamId, candidate)[0] ?? null;
}

function mergePlannedScopes(existing: readonly string[], incoming: readonly string[]): string[] {
  if (existing.length === 0 || incoming.length === 0) return [];
  const seen = new Set<string>(existing);
  const merged = [...existing];
  for (const scope of incoming) {
    if (!seen.has(scope)) {
      seen.add(scope);
      merged.push(scope);
    }
  }
  return merged;
}

function withImmediateTx<T>(db: Db, fn: () => T): T {
  const sqlite = (db as { $client?: { inTransaction?: boolean } }).$client;
  if (sqlite?.inTransaction === true) return fn();
  return db.transaction(fn, { behavior: 'immediate' });
}

export function acquireWorkerScopeLease(
  db: Db,
  input: AcquireWorkerScopeLeaseInput,
): AcquireWorkerScopeLeaseResult {
  const repoTrimmed = input.repo.trim();
  const repoKey = normalizeRepo(repoTrimmed);
  const candidateScopes = normalizeScopeList(input.plannedScopes);
  const issueId = normalizeIssueId(input.issueId);
  const now = input.now ?? nowMs();

  if (isReadOnlyScopeTask(input) || repoKey === '') {
    return {
      acquired: true,
      lease: {
        sessionId: input.sessionId,
        teamId: input.teamId,
        todoId: input.todoId ?? null,
        repo: repoTrimmed,
        issueId,
        plannedScopes: candidateScopes,
        touchedFiles: [],
        acquiredAt: now,
      },
    };
  }

  return withImmediateTx(db, () => {
    const existing = db
      .select()
      .from(workerScopeLease)
      .where(eq(workerScopeLease.sessionId, input.sessionId))
      .get();

    const effectiveScopes =
      input.mergeExistingScopes === true &&
      existing !== undefined &&
      existing.releasedAt === null &&
      existing.repoKey === repoKey
        ? mergePlannedScopes(existing.plannedScopes, candidateScopes)
        : candidateScopes;

    const collision = findWorkerScopeCollision(db, input.teamId, {
      sessionId: input.sessionId,
      repo: repoTrimmed,
      issueId,
      plannedScopes: effectiveScopes,
      allowUnscoped: input.allowUnscoped,
    });

    if (collision !== null) {
      if (input.parkOnCollision !== false) {
        const priorWait = db
          .select()
          .from(workerScopeWait)
          .where(eq(workerScopeWait.sessionId, input.sessionId))
          .get();
        const persistedScopes = input.plannedScopes === undefined ? null : candidateScopes;
        const preferredMachineId =
          input.preferredMachineId !== undefined
            ? input.preferredMachineId
            : (priorWait?.preferredMachineId ?? null);
        const createdAt = priorWait?.createdAt ?? now;

        db.insert(workerScopeWait)
          .values({
            sessionId: input.sessionId,
            teamId: input.teamId,
            blockerSessionId: collision.blockerSessionId,
            projectId: repoTrimmed,
            issueId,
            plannedScopes: persistedScopes,
            preferredMachineId,
            createdAt,
          })
          .onConflictDoUpdate({
            target: workerScopeWait.sessionId,
            set: {
              teamId: input.teamId,
              blockerSessionId: collision.blockerSessionId,
              projectId: repoTrimmed,
              issueId,
              plannedScopes: persistedScopes,
              preferredMachineId,
              createdAt,
            },
          })
          .run();
      }
      return { acquired: false as const, conflict: collision };
    }

    const sameRepoAsExisting = existing !== undefined && existing.repoKey === repoKey;
    const preservedTouched = sameRepoAsExisting ? existing.touchedFiles : [];
    const preservedAlerts =
      sameRepoAsExisting && existing.releasedAt === null ? existing.alertedOverlaps : [];
    const acquiredAt =
      sameRepoAsExisting && existing.releasedAt === null ? existing.acquiredAt : now;
    const resolvedTodoId =
      input.todoId !== undefined
        ? input.todoId
        : (existing?.todoId ??
          db
            .select({ id: todo.id })
            .from(todo)
            .where(and(eq(todo.teamId, input.teamId), eq(todo.latestBuildId, input.sessionId)))
            .get()?.id ??
          null);

    db.insert(workerScopeLease)
      .values({
        sessionId: input.sessionId,
        teamId: input.teamId,
        todoId: resolvedTodoId,
        repo: repoTrimmed,
        repoKey,
        issueId,
        plannedScopes: effectiveScopes,
        touchedFiles: preservedTouched,
        alertedOverlaps: preservedAlerts,
        acquiredAt,
        releasedAt: null,
      })
      .onConflictDoUpdate({
        target: workerScopeLease.sessionId,
        set: {
          teamId: input.teamId,
          todoId: resolvedTodoId,
          repo: repoTrimmed,
          repoKey,
          issueId,
          plannedScopes: effectiveScopes,
          touchedFiles: preservedTouched,
          alertedOverlaps: preservedAlerts,
          acquiredAt,
          releasedAt: null,
        },
      })
      .run();

    db.delete(workerScopeWait).where(eq(workerScopeWait.sessionId, input.sessionId)).run();

    return {
      acquired: true as const,
      lease: {
        sessionId: input.sessionId,
        teamId: input.teamId,
        todoId: resolvedTodoId,
        repo: repoTrimmed,
        issueId,
        plannedScopes: effectiveScopes,
        touchedFiles: preservedTouched,
        acquiredAt,
      },
    };
  });
}

export function attachTodoIdToWorkerScopeLease(db: Db, sessionId: string, todoId: string): void {
  db.update(workerScopeLease)
    .set({ todoId })
    .where(eq(workerScopeLease.sessionId, sessionId))
    .run();
}

export function releaseWorkerScopeLease(
  db: Db,
  sessionId: string,
  now: number = nowMs(),
): { readonly released: boolean; readonly unblockedSessionIds: readonly string[] } {
  return withImmediateTx(db, () => {
    const updated = db
      .update(workerScopeLease)
      .set({ releasedAt: now })
      .where(and(eq(workerScopeLease.sessionId, sessionId), isNull(workerScopeLease.releasedAt)))
      .run();
    db.delete(workerScopeWait).where(eq(workerScopeWait.sessionId, sessionId)).run();
    const waiters = db
      .select({ sessionId: workerScopeWait.sessionId })
      .from(workerScopeWait)
      .where(eq(workerScopeWait.blockerSessionId, sessionId))
      .orderBy(asc(workerScopeWait.createdAt), asc(workerScopeWait.sessionId))
      .all();
    return {
      released: updated.changes > 0,
      unblockedSessionIds: waiters.map((w) => w.sessionId),
    };
  });
}

export function listActiveWorkerScopeLeases(db: Db, teamId?: string): readonly WorkerScopeLease[] {
  const rows =
    teamId === undefined
      ? db
          .select()
          .from(workerScopeLease)
          .where(isNull(workerScopeLease.releasedAt))
          .orderBy(asc(workerScopeLease.acquiredAt), asc(workerScopeLease.sessionId))
          .all()
      : db
          .select()
          .from(workerScopeLease)
          .where(and(eq(workerScopeLease.teamId, teamId), isNull(workerScopeLease.releasedAt)))
          .orderBy(asc(workerScopeLease.acquiredAt), asc(workerScopeLease.sessionId))
          .all();
  return rows.map(toReadonlyLease);
}

export function readPendingScopeWait(db: Db, sessionId: string): PendingWorkerScopeWait | null {
  const row = db
    .select()
    .from(workerScopeWait)
    .where(eq(workerScopeWait.sessionId, sessionId))
    .get();
  return row === undefined ? null : toPendingWait(row);
}

export function isSessionWaitingOnScopeLease(db: Db, sessionId: string): boolean {
  return readPendingScopeWait(db, sessionId) !== null;
}

export function clearPendingScopeWait(db: Db, sessionId: string): void {
  db.delete(workerScopeWait).where(eq(workerScopeWait.sessionId, sessionId)).run();
}

export function reportWorkerTouchedFiles(
  db: Db,
  input: {
    readonly sessionId: string;
    readonly files: readonly string[];
    readonly teamId?: string;
    readonly repo?: string;
    readonly now?: number;
  },
): readonly TouchedFileOverlapAlert[] {
  const normalizedFiles = normalizeScopeList(input.files);
  if (normalizedFiles.length === 0) return [];
  const detectedAt = input.now ?? nowMs();

  return withImmediateTx(db, () => {
    const current = db
      .select()
      .from(workerScopeLease)
      .where(
        and(eq(workerScopeLease.sessionId, input.sessionId), isNull(workerScopeLease.releasedAt)),
      )
      .get();

    const teamId = current?.teamId ?? input.teamId;
    const repo = current?.repo ?? input.repo?.trim();
    if (teamId === undefined || repo === undefined || repo === '') return [];
    const repoKey = current?.repoKey ?? normalizeRepo(repo);

    let nextCurrentTouched = current?.touchedFiles ?? [];
    const currentAlertSet = new Set<string>(current?.alertedOverlaps ?? []);

    if (current !== undefined) {
      const touchedSet = new Set(current.touchedFiles);
      let touchedChanged = false;
      for (const file of normalizedFiles) {
        if (!touchedSet.has(file)) {
          touchedSet.add(file);
          touchedChanged = true;
        }
      }
      if (touchedChanged) {
        nextCurrentTouched = [...touchedSet];
        db.update(workerScopeLease)
          .set({ touchedFiles: nextCurrentTouched })
          .where(eq(workerScopeLease.sessionId, current.sessionId))
          .run();
      }
    }

    const others = queryActiveLeasesForRepo(db, teamId, repoKey).filter(
      (other) => other.sessionId !== input.sessionId,
    );
    const alerts: TouchedFileOverlapAlert[] = [];
    let currentAlertsDirty = false;

    for (const other of others) {
      const otherTouched = new Set(other.touchedFiles);
      const otherAlertSet = new Set(other.alertedOverlaps);
      let otherAlertsDirty = false;
      const newOverlaps: string[] = [];

      for (const file of normalizedFiles) {
        if (!otherTouched.has(file)) continue;
        const [firstId, secondId] =
          input.sessionId < other.sessionId
            ? [input.sessionId, other.sessionId]
            : [other.sessionId, input.sessionId];
        const alertKey = `${firstId}|${secondId}|${file}`;
        if (currentAlertSet.has(alertKey) || otherAlertSet.has(alertKey)) continue;
        currentAlertSet.add(alertKey);
        otherAlertSet.add(alertKey);
        currentAlertsDirty = true;
        otherAlertsDirty = true;
        newOverlaps.push(file);
      }

      if (otherAlertsDirty) {
        db.update(workerScopeLease)
          .set({ alertedOverlaps: [...otherAlertSet] })
          .where(eq(workerScopeLease.sessionId, other.sessionId))
          .run();
      }

      if (newOverlaps.length > 0) {
        alerts.push({
          repo,
          sessionId: input.sessionId,
          otherSessionId: other.sessionId,
          overlappingFiles: newOverlaps,
          detectedAt,
        });
      }
    }

    if (current !== undefined && currentAlertsDirty) {
      db.update(workerScopeLease)
        .set({ alertedOverlaps: [...currentAlertSet] })
        .where(eq(workerScopeLease.sessionId, current.sessionId))
        .run();
    }

    return alerts;
  });
}

/**
 * Reconcile persisted scope leases and pending scope waits on server startup.
 *
 * Safety invariant (B-13): leases are released ONLY when the owning session reached an ended
 * `OarSessionStatus` or the linked todo reached an ended/archived phase — NEVER by wall-clock TTL
 * while a session is `parked_offline`, `warm_idle`, or otherwise non-ended.
 */
export function reconcileWorkerScopeLeasesOnStartup(
  db: Db,
  options: { readonly now?: number; readonly logger?: Pick<Logger, 'warn' | 'info'> } = {},
): StartupScopeReconcileResult {
  const now = options.now ?? nowMs();

  const result = withImmediateTx(db, () => {
    const activeLeases = db
      .select()
      .from(workerScopeLease)
      .where(isNull(workerScopeLease.releasedAt))
      .orderBy(asc(workerScopeLease.acquiredAt), asc(workerScopeLease.sessionId))
      .all();

    const releasedSessionIds: string[] = [];
    for (const lease of activeLeases) {
      const sessionRow = db
        .select({ id: session.id, status: session.status })
        .from(session)
        .where(eq(session.id, lease.sessionId))
        .get();
      const todoRow =
        lease.todoId !== null
          ? db
              .select({ id: todo.id, phase: todo.phase, archivedAt: todo.archivedAt })
              .from(todo)
              .where(eq(todo.id, lease.todoId))
              .get()
          : db
              .select({ id: todo.id, phase: todo.phase, archivedAt: todo.archivedAt })
              .from(todo)
              .where(and(eq(todo.teamId, lease.teamId), eq(todo.latestBuildId, lease.sessionId)))
              .get();

      const sessionEnded = sessionRow !== undefined && isEndedOarSessionStatus(sessionRow.status);
      const todoEnded =
        todoRow !== undefined && (todoRow.archivedAt !== null || isEndedPhase(todoRow.phase));

      if (sessionEnded || todoEnded) {
        db.update(workerScopeLease)
          .set({ releasedAt: now })
          .where(
            and(
              eq(workerScopeLease.sessionId, lease.sessionId),
              isNull(workerScopeLease.releasedAt),
            ),
          )
          .run();
        releasedSessionIds.push(lease.sessionId);
      }
    }

    const remainingActiveSessionIds = new Set(
      db
        .select({ sessionId: workerScopeLease.sessionId })
        .from(workerScopeLease)
        .where(isNull(workerScopeLease.releasedAt))
        .all()
        .map((row) => row.sessionId),
    );

    const waits = db
      .select()
      .from(workerScopeWait)
      .orderBy(asc(workerScopeWait.createdAt), asc(workerScopeWait.sessionId))
      .all();

    const cleanedWaitSessionIds: string[] = [];
    const unblockedSessionIds: string[] = [];

    for (const wait of waits) {
      const waitSession = db
        .select({ id: session.id, status: session.status })
        .from(session)
        .where(eq(session.id, wait.sessionId))
        .get();
      const waitTodo = db
        .select({ id: todo.id, phase: todo.phase, archivedAt: todo.archivedAt })
        .from(todo)
        .where(and(eq(todo.teamId, wait.teamId), eq(todo.latestBuildId, wait.sessionId)))
        .get();

      const ownEnded =
        (waitSession !== undefined && isEndedOarSessionStatus(waitSession.status)) ||
        (waitTodo !== undefined && (waitTodo.archivedAt !== null || isEndedPhase(waitTodo.phase)));

      if (ownEnded) {
        db.delete(workerScopeWait).where(eq(workerScopeWait.sessionId, wait.sessionId)).run();
        cleanedWaitSessionIds.push(wait.sessionId);
        continue;
      }

      if (!remainingActiveSessionIds.has(wait.blockerSessionId)) {
        unblockedSessionIds.push(wait.sessionId);
      }
    }

    // Observe pre-existing active building todos whose non-ended sessions have no lease row
    // (legacy pre-migration upgrade) without crashing or locking up boot.
    const legacyBuilding = db
      .select({
        sessionId: session.id,
        projectId: todo.projectId,
        repoKind: project.repoKind,
      })
      .from(todo)
      .innerJoin(session, eq(session.id, todo.latestBuildId))
      .leftJoin(project, eq(project.id, todo.projectId))
      .where(
        and(
          eq(todo.phase, 'building'),
          isNull(todo.archivedAt),
          eq(session.kind, 'worker'),
          notInArray(session.status, ['completed', 'failed', 'disposed', 'interrupted']),
        ),
      )
      .all();

    const unleasedActiveSessionIds: string[] = [];
    for (const row of legacyBuilding) {
      if (row.projectId === null || row.repoKind === null) continue;
      if (remainingActiveSessionIds.has(row.sessionId)) continue;
      unleasedActiveSessionIds.push(row.sessionId);
    }

    return {
      releasedSessionIds,
      cleanedWaitSessionIds,
      unblockedSessionIds,
      unleasedActiveSessionIds,
    };
  });

  if (result.unleasedActiveSessionIds.length > 0) {
    options.logger?.warn(
      {
        event: 'worker_scope_unleased_legacy_sessions',
        count: result.unleasedActiveSessionIds.length,
        sessionIds: result.unleasedActiveSessionIds,
      },
      'found pre-existing active building worker sessions without SQLite scope lease rows',
    );
  }

  return result;
}
