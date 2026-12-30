import type { RoleProfile } from '../contracts/dune-role-types.js';

export const COORDINATOR_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'coordinator',
  label: 'Coordinator',
  canWriteWorkspace: false,
  canDispatchTasks: true,
  canAskOwner: true,
  canMutateDurableState: true,
  canSpawnSubworker: false,
  maxSubworkerDepth: 0,
  allowedTrustTiers: Object.freeze(['read_only', 'owner_interaction', 'state_mutation'] as const),
  maxTurns: null,
});
