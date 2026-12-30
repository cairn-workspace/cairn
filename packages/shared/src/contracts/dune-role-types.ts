import { z } from 'zod';

export const DUNE_ROLES = ['coordinator', 'worker', 'side_chat', 'oneshot'] as const;
export type DuneRole = (typeof DUNE_ROLES)[number];
export const duneRoleSchema = z.enum(DUNE_ROLES);

export const WORKER_MAX_SUBWORKER_DEPTH = 1;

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
  readonly canSpawnSubworker: boolean;
  readonly maxSubworkerDepth: number;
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
  canSpawnSubworker: z.boolean(),
  maxSubworkerDepth: z.number().int().min(0),
  allowedTrustTiers: z.array(duneToolTrustTierSchema).min(1),
  maxTurns: z.number().int().positive().nullable(),
});
