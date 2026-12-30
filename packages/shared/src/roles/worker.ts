import { type RoleProfile, WORKER_MAX_SUBWORKER_DEPTH } from '../contracts/dune-role-types.js';

export const WORKER_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'worker',
  label: 'Worker',
  canWriteWorkspace: true,
  canDispatchTasks: false,
  canAskOwner: true,
  canMutateDurableState: false,
  canSpawnSubworker: true,
  maxSubworkerDepth: WORKER_MAX_SUBWORKER_DEPTH,
  allowedTrustTiers: Object.freeze(['read_only', 'owner_interaction', 'workspace_exec'] as const),
  maxTurns: null,
});

export const CHILD_WORKER_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'worker',
  label: 'Worker (depth 1)',
  canWriteWorkspace: true,
  canDispatchTasks: false,
  canAskOwner: false,
  canMutateDurableState: false,
  canSpawnSubworker: false,
  maxSubworkerDepth: 0,
  allowedTrustTiers: Object.freeze(['read_only', 'workspace_exec'] as const),
  maxTurns: null,
});

export const READONLY_CHILD_WORKER_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'worker',
  label: 'Worker (depth 1, read-only)',
  canWriteWorkspace: false,
  canDispatchTasks: false,
  canAskOwner: false,
  canMutateDurableState: false,
  canSpawnSubworker: false,
  maxSubworkerDepth: 0,
  allowedTrustTiers: Object.freeze(['read_only'] as const),
  maxTurns: 8,
});

export function canWorkerSpawnSubworker(
  depth: number,
  maxDepth = WORKER_MAX_SUBWORKER_DEPTH,
): boolean {
  if (!Number.isInteger(depth) || depth < 0) return false;
  if (!Number.isInteger(maxDepth) || maxDepth <= 0) return false;
  const effectiveMaxDepth = Math.min(maxDepth, WORKER_MAX_SUBWORKER_DEPTH);
  return depth < effectiveMaxDepth;
}

export function resolveWorkerRoleProfile(options?: {
  readonly depth?: number;
  readonly readOnly?: boolean;
}): RoleProfile {
  const depth = options?.depth ?? 0;
  if (!canWorkerSpawnSubworker(depth)) {
    return options?.readOnly === true
      ? READONLY_CHILD_WORKER_ROLE_PROFILE
      : CHILD_WORKER_ROLE_PROFILE;
  }
  return WORKER_ROLE_PROFILE;
}
