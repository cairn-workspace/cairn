import type { RoleProfile } from '../contracts/dune-role-types.js';

export const SIDE_CHAT_ROLE_PROFILE: RoleProfile = Object.freeze({
  role: 'side_chat',
  label: 'Side Chat (/btw)',
  canWriteWorkspace: false,
  canDispatchTasks: false,
  canAskOwner: false,
  canMutateDurableState: false,
  canSpawnSubworker: false,
  maxSubworkerDepth: 0,
  allowedTrustTiers: Object.freeze(['read_only'] as const),
  maxTurns: 4,
});
