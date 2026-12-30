import type { RoleProfile } from '../contracts/dune-role-types.js';

export const ONESHOT_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'oneshot',
  label: 'One-Shot',
  canWriteWorkspace: false,
  canDispatchTasks: false,
  canAskOwner: false,
  canMutateDurableState: false,
  canSpawnSubworker: false,
  maxSubworkerDepth: 0,
  allowedTrustTiers: Object.freeze(['read_only'] as const),
  maxTurns: 1,
});
