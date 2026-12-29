import type { RoleProfile } from '../contracts/dune-role-types.js';

export const HELPER_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'helper',
  label: 'Helper',
  canWriteWorkspace: false,
  canDispatchTasks: false,
  canAskOwner: false,
  canMutateDurableState: false,
  allowedTrustTiers: Object.freeze(['read_only'] as const),
  maxTurns: 8,
});
