import { nowMs } from '../../lib/ids.js';

export interface WorkerScopeLease {
  readonly sessionId: string;
  readonly teamId: string;
  readonly repo: string;
  readonly issueId: string | null;
  readonly plannedScopes: readonly string[];
  readonly touchedFiles: readonly string[];
  readonly acquiredAt: number;
}

export type WorkerScopeCollision =
  | {
      readonly kind: 'issue';
      readonly blockerSessionId: string;
      readonly repo: string;
      readonly issueId: string;
    }
  | {
      readonly kind: 'scope';
      readonly blockerSessionId: string;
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

interface MutableWorkerScopeLease {
  readonly sessionId: string;
  readonly teamId: string;
  readonly repo: string;
  readonly issueId: string | null;
  readonly plannedScopes: readonly string[];
  readonly touchedFiles: Set<string>;
  readonly acquiredAt: number;
}

interface WorkerScopeLeaseStore {
  readonly leases: Map<string, MutableWorkerScopeLease>;
  readonly waitersByBlocker: Map<string, Set<string>>;
  readonly alertedOverlaps: Set<string>;
}

const scopeLeaseStores = new WeakMap<object, WorkerScopeLeaseStore>();

function storeOf(db: object): WorkerScopeLeaseStore {
  let store = scopeLeaseStores.get(db);
  if (store === undefined) {
    store = {
      leases: new Map(),
      waitersByBlocker: new Map(),
      alertedOverlaps: new Set(),
    };
    scopeLeaseStores.set(db, store);
  }
  return store;
}

export function normalizeScopePath(raw: string): string {
  let normalized = raw.trim().replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.startsWith('/')) normalized = normalized.slice(1);
  while (normalized.endsWith('/**') || normalized.endsWith('/*')) {
    normalized = normalized.slice(0, normalized.lastIndexOf('/'));
  }
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

function normalizeRepo(repo: string): string {
  return repo.trim().toLowerCase();
}

function normalizeIssueId(issueId: string | null | undefined): string | null {
  const trimmed = (issueId?.trim() ?? '').replace(/^#+/, '').trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeScopeList(scopes: readonly string[] | undefined): string[] {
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

function toReadonlyLease(entry: MutableWorkerScopeLease): WorkerScopeLease {
  return {
    sessionId: entry.sessionId,
    teamId: entry.teamId,
    repo: entry.repo,
    issueId: entry.issueId,
    plannedScopes: entry.plannedScopes,
    touchedFiles: [...entry.touchedFiles],
    acquiredAt: entry.acquiredAt,
  };
}

export function findWorkerScopeCollision(
  db: object,
  teamId: string,
  candidate: {
    readonly sessionId: string;
    readonly repo: string;
    readonly issueId?: string | null;
    readonly plannedScopes?: readonly string[];
  },
): WorkerScopeCollision | null {
  const store = storeOf(db);
  const repoKey = normalizeRepo(candidate.repo);
  if (repoKey === '') return null;
  const issueId = normalizeIssueId(candidate.issueId);
  const candidateScopes = normalizeScopeList(candidate.plannedScopes);

  for (const lease of store.leases.values()) {
    if (lease.sessionId === candidate.sessionId) continue;
    if (lease.teamId !== teamId) continue;
    if (normalizeRepo(lease.repo) !== repoKey) continue;
    if (issueId !== null && lease.issueId !== null && lease.issueId === issueId) {
      return {
        kind: 'issue',
        blockerSessionId: lease.sessionId,
        repo: lease.repo,
        issueId,
      };
    }
    if (candidateScopes.length === 0) continue;
    const heldScopes = [...lease.plannedScopes, ...lease.touchedFiles];
    const overlapping = candidateScopes.filter((scope) =>
      heldScopes.some((held) => scopesOverlap(scope, held)),
    );
    if (overlapping.length > 0) {
      return {
        kind: 'scope',
        blockerSessionId: lease.sessionId,
        repo: lease.repo,
        overlappingScopes: overlapping,
      };
    }
  }
  return null;
}

export function acquireWorkerScopeLease(
  db: object,
  input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly repo: string;
    readonly issueId?: string | null;
    readonly plannedScopes?: readonly string[];
    readonly now?: number;
  },
): AcquireWorkerScopeLeaseResult {
  const store = storeOf(db);
  const collision = findWorkerScopeCollision(db, input.teamId, input);
  if (collision !== null) {
    let waiters = store.waitersByBlocker.get(collision.blockerSessionId);
    if (waiters === undefined) {
      waiters = new Set();
      store.waitersByBlocker.set(collision.blockerSessionId, waiters);
    }
    waiters.add(input.sessionId);
    return { acquired: false, conflict: collision };
  }
  const entry: MutableWorkerScopeLease = {
    sessionId: input.sessionId,
    teamId: input.teamId,
    repo: input.repo.trim(),
    issueId: normalizeIssueId(input.issueId),
    plannedScopes: normalizeScopeList(input.plannedScopes),
    touchedFiles: new Set(),
    acquiredAt: input.now ?? nowMs(),
  };
  store.leases.set(input.sessionId, entry);
  return { acquired: true, lease: toReadonlyLease(entry) };
}

export function releaseWorkerScopeLease(
  db: object,
  sessionId: string,
): { readonly released: boolean; readonly unblockedSessionIds: readonly string[] } {
  const store = storeOf(db);
  const released = store.leases.delete(sessionId);
  const waiters = store.waitersByBlocker.get(sessionId);
  store.waitersByBlocker.delete(sessionId);
  for (const waitingSet of store.waitersByBlocker.values()) {
    waitingSet.delete(sessionId);
  }
  for (const key of store.alertedOverlaps) {
    if (key.includes(`|${sessionId}|`) || key.startsWith(`${sessionId}|`)) {
      store.alertedOverlaps.delete(key);
    }
  }
  return {
    released,
    unblockedSessionIds: waiters === undefined ? [] : [...waiters],
  };
}

export function listActiveWorkerScopeLeases(
  db: object,
  teamId?: string,
): readonly WorkerScopeLease[] {
  const store = storeOf(db);
  const result: WorkerScopeLease[] = [];
  for (const entry of store.leases.values()) {
    if (teamId !== undefined && entry.teamId !== teamId) continue;
    result.push(toReadonlyLease(entry));
  }
  return result;
}

export function reportWorkerTouchedFiles(
  db: object,
  input: {
    readonly sessionId: string;
    readonly files: readonly string[];
    readonly now?: number;
  },
): readonly TouchedFileOverlapAlert[] {
  const store = storeOf(db);
  const current = store.leases.get(input.sessionId);
  if (current === undefined) return [];
  const normalizedFiles = normalizeScopeList(input.files);
  for (const file of normalizedFiles) {
    current.touchedFiles.add(file);
  }
  if (normalizedFiles.length === 0) return [];
  const repoKey = normalizeRepo(current.repo);
  const detectedAt = input.now ?? nowMs();
  const alerts: TouchedFileOverlapAlert[] = [];

  for (const other of store.leases.values()) {
    if (other.sessionId === current.sessionId) continue;
    if (other.teamId !== current.teamId) continue;
    if (normalizeRepo(other.repo) !== repoKey) continue;
    const newOverlaps: string[] = [];
    for (const file of normalizedFiles) {
      if (!other.touchedFiles.has(file)) continue;
      const [firstId, secondId] =
        current.sessionId < other.sessionId
          ? [current.sessionId, other.sessionId]
          : [other.sessionId, current.sessionId];
      const alertKey = `${firstId}|${secondId}|${file}`;
      if (store.alertedOverlaps.has(alertKey)) continue;
      store.alertedOverlaps.add(alertKey);
      newOverlaps.push(file);
    }
    if (newOverlaps.length > 0) {
      alerts.push({
        repo: current.repo,
        sessionId: current.sessionId,
        otherSessionId: other.sessionId,
        overlappingFiles: newOverlaps,
        detectedAt,
      });
    }
  }
  return alerts;
}
