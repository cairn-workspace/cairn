import type { RoleProfile } from '../contracts/dune-role-types.js';

export const WORKER_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'worker',
  label: 'Worker',
  canWriteWorkspace: true,
  canDispatchTasks: false,
  canAskOwner: true,
  canMutateDurableState: false,
  allowedTrustTiers: Object.freeze(['read_only', 'owner_interaction', 'workspace_exec'] as const),
  maxTurns: null,
});
