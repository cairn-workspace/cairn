import { COORDINATOR_ROLE_PROFILE } from '../roles/coordinator.js';
import { HELPER_ROLE_PROFILE } from '../roles/helper.js';
import { ONESHOT_ROLE_PROFILE } from '../roles/oneshot.js';
import { SIDE_CHAT_ROLE_PROFILE } from '../roles/side-chat.js';
import { WORKER_ROLE_PROFILE } from '../roles/worker.js';
import type { DuneRole, DuneToolTrustTier, RoleProfile } from './dune-role-types.js';

export {
  DUNE_ROLES,
  DUNE_TOOL_TRUST_TIERS,
  type DuneRole,
  type DuneToolTrustTier,
  duneRoleSchema,
  duneToolTrustTierSchema,
  type RoleProfile,
  roleProfileSchema,
} from './dune-role-types.js';

export type RoleCapability =
  'write_workspace' | 'dispatch_tasks' | 'ask_owner' | 'mutate_durable_state';

export const DUNE_ROLE_PROFILES: Readonly<Record<DuneRole, RoleProfile>> = Object.freeze({
  coordinator: COORDINATOR_ROLE_PROFILE,
  worker: WORKER_ROLE_PROFILE,
  helper: HELPER_ROLE_PROFILE,
  side_chat: SIDE_CHAT_ROLE_PROFILE,
  oneshot: ONESHOT_ROLE_PROFILE,
});

export function getRoleProfile(role: DuneRole): RoleProfile {
  return DUNE_ROLE_PROFILES[role];
}

export function roleHasCapability(role: DuneRole, capability: RoleCapability): boolean {
  const profile = DUNE_ROLE_PROFILES[role];
  switch (capability) {
    case 'write_workspace':
      return profile.canWriteWorkspace;
    case 'dispatch_tasks':
      return profile.canDispatchTasks;
    case 'ask_owner':
      return profile.canAskOwner;
    case 'mutate_durable_state':
      return profile.canMutateDurableState;
  }
}

export function roleAllowsTrustTier(role: DuneRole, tier: DuneToolTrustTier): boolean {
  return DUNE_ROLE_PROFILES[role].allowedTrustTiers.includes(tier);
}

export function assertRoleCapability(role: DuneRole, capability: RoleCapability): void {
  if (!roleHasCapability(role, capability)) {
    throw new Error(`Role "${role}" is not permitted capability "${capability}"`);
  }
}

export function assertRoleTrustTier(role: DuneRole, tier: DuneToolTrustTier): void {
  if (!roleAllowsTrustTier(role, tier)) {
    throw new Error(`Role "${role}" is not permitted trust tier "${tier}"`);
  }
}
