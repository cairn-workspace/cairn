import { z } from 'zod';

export const DUNE_ROLES = ['coordinator', 'worker', 'helper', 'side_chat', 'oneshot'] as const;
export type DuneRole = (typeof DUNE_ROLES)[number];
export const duneRoleSchema = z.enum(DUNE_ROLES);

export const DUNE_TOOL_TRUST_TIERS = [
  'read_only',
  'owner_interaction',
  'state_mutation',
  'workspace_exec',
] as const;
export type DuneToolTrustTier = (typeof DUNE_TOOL_TRUST_TIERS)[number];
export const duneToolTrustTierSchema = z.enum(DUNE_TOOL_TRUST_TIERS);

export interface RoleProfile {
  readonly role: DuneRole;
  readonly label: string;
  readonly canWriteWorkspace: boolean;
  readonly canDispatchTasks: boolean;
  readonly canAskOwner: boolean;
  readonly canMutateDurableState: boolean;
  readonly allowedTrustTiers: readonly DuneToolTrustTier[];
  readonly maxTurns: number | null;
}

export const roleProfileSchema = z.object({
  role: duneRoleSchema,
  label: z.string().min(1),
  canWriteWorkspace: z.boolean(),
  canDispatchTasks: z.boolean(),
  canAskOwner: z.boolean(),
  canMutateDurableState: z.boolean(),
  allowedTrustTiers: z.array(duneToolTrustTierSchema).min(1),
  maxTurns: z.number().int().positive().nullable(),
});

export const DUNE_ROLE_PROFILES: Readonly<Record<DuneRole, RoleProfile>> = Object.freeze({
  coordinator: Object.freeze({
    role: 'coordinator',
    label: 'Coordinator',
    canWriteWorkspace: false,
    canDispatchTasks: true,
    canAskOwner: true,
    canMutateDurableState: true,
    allowedTrustTiers: Object.freeze(['read_only', 'owner_interaction', 'state_mutation'] as const),
    maxTurns: null,
  }),
  worker: Object.freeze({
    role: 'worker',
    label: 'Worker',
    canWriteWorkspace: true,
    canDispatchTasks: false,
    canAskOwner: true,
    canMutateDurableState: false,
    allowedTrustTiers: Object.freeze(['read_only', 'owner_interaction', 'workspace_exec'] as const),
    maxTurns: null,
  }),
  helper: Object.freeze({
    role: 'helper',
    label: 'Helper',
    canWriteWorkspace: false,
    canDispatchTasks: false,
    canAskOwner: false,
    canMutateDurableState: false,
    allowedTrustTiers: Object.freeze(['read_only'] as const),
    maxTurns: 8,
  }),
  side_chat: Object.freeze({
    role: 'side_chat',
    label: 'Side Chat (/btw)',
    canWriteWorkspace: false,
    canDispatchTasks: false,
    canAskOwner: false,
    canMutateDurableState: false,
    allowedTrustTiers: Object.freeze(['read_only'] as const),
    maxTurns: 4,
  }),
  oneshot: Object.freeze({
    role: 'oneshot',
    label: 'One-Shot',
    canWriteWorkspace: false,
    canDispatchTasks: false,
    canAskOwner: false,
    canMutateDurableState: false,
    allowedTrustTiers: Object.freeze(['read_only'] as const),
    maxTurns: 1,
  }),
});

export function getRoleProfile(role: DuneRole): RoleProfile {
  return DUNE_ROLE_PROFILES[role];
}
