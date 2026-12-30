import { COORDINATOR_ROLE_PROFILE } from '../roles/coordinator.js';
import { HELPER_ROLE_PROFILE } from '../roles/helper.js';
import { ONESHOT_ROLE_PROFILE } from '../roles/oneshot.js';
import { SIDE_CHAT_ROLE_PROFILE } from '../roles/side-chat.js';
import { WORKER_ROLE_PROFILE } from '../roles/worker.js';
import type { DuneRole, RoleProfile } from './dune-role-types.js';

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
