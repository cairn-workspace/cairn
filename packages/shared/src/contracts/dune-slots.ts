import { z } from 'zod';
import {
  type DuneRole,
  type DuneToolTrustTier,
  duneRoleSchema,
  duneToolTrustTierSchema,
} from './dune-roles.js';

export * from './dune-roles.js';

export interface ToolSlotInput<TInput extends z.ZodTypeAny, TResult> {
  readonly name: string;
  readonly roles: readonly [DuneRole, ...DuneRole[]];
  readonly trustTier: DuneToolTrustTier;
  readonly inputSchema: TInput;
  readonly handler: (input: z.infer<TInput>) => Promise<TResult> | TResult;
  readonly evalCaseIds: readonly [string, ...string[]];
}

export interface ToolSlotDefinition<TInput extends z.ZodTypeAny, TResult> {
  readonly name: string;
  readonly roles: readonly DuneRole[];
  readonly trustTier: DuneToolTrustTier;
  readonly inputSchema: TInput;
  readonly handler: (input: z.infer<TInput>) => Promise<TResult> | TResult;
  readonly evalCaseIds: readonly string[];
}

export function defineTool<TInput extends z.ZodTypeAny, TResult>(
  spec: ToolSlotInput<TInput, TResult>,
): ToolSlotDefinition<TInput, TResult> {
  const name = spec.name.trim();
  if (name.length === 0) throw new Error('defineTool requires a non-empty tool name');
  if (!Array.isArray(spec.roles) || spec.roles.length === 0) {
    throw new Error(`defineTool(${name}) requires at least one DuneRole`);
  }
  const seenRoles = new Set<DuneRole>();
  for (const role of spec.roles) {
    const parsed = duneRoleSchema.safeParse(role);
    if (!parsed.success) throw new Error(`defineTool(${name}) has invalid role: ${String(role)}`);
    if (seenRoles.has(parsed.data)) {
      throw new Error(`defineTool(${name}) has duplicate role: ${parsed.data}`);
    }
    seenRoles.add(parsed.data);
  }
  const parsedTier = duneToolTrustTierSchema.safeParse(spec.trustTier);
  if (!parsedTier.success) {
    throw new Error(`defineTool(${name}) has invalid trustTier: ${String(spec.trustTier)}`);
  }
  if (typeof spec.handler !== 'function') {
    throw new Error(`defineTool(${name}) requires a handler function`);
  }
  if (spec.inputSchema === undefined || typeof spec.inputSchema.safeParse !== 'function') {
    throw new Error(`defineTool(${name}) requires a Zod inputSchema`);
  }
  if (!Array.isArray(spec.evalCaseIds) || spec.evalCaseIds.length === 0) {
    throw new Error(`defineTool(${name}) requires at least one evalCaseIds entry`);
  }
  const seenEvals = new Set<string>();
  const normalizedEvals: string[] = [];
  for (const rawId of spec.evalCaseIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (id.length === 0) throw new Error(`defineTool(${name}) has empty evalCaseIds entry`);
    if (seenEvals.has(id)) {
      throw new Error(`defineTool(${name}) has duplicate evalCaseIds entry: ${id}`);
    }
    seenEvals.add(id);
    normalizedEvals.push(id);
  }
  return Object.freeze({
    name,
    roles: Object.freeze([...seenRoles]),
    trustTier: parsedTier.data,
    inputSchema: spec.inputSchema,
    handler: spec.handler,
    evalCaseIds: Object.freeze(normalizedEvals),
  });
}

export const DURABLE_STATE_KEYS = [
  'todo.phase',
  'chief.watches',
  'account_holds',
  'plannedScopes',
  'interaction_card_settlement',
  'deleteTodo',
  'deleteProject',
  'OarStreamStore.projection',
] as const;
export type DurableStateKey = (typeof DURABLE_STATE_KEYS)[number];
export const durableStateKeySchema = z.enum(DURABLE_STATE_KEYS);

export interface SingleWriterEntry {
  readonly state: DurableStateKey;
  readonly ownerModule: string;
  readonly description: string;
}

export const SINGLE_WRITER_REGISTRY: Readonly<Record<DurableStateKey, SingleWriterEntry>> =
  Object.freeze({
    'todo.phase': Object.freeze({
      state: 'todo.phase',
      ownerModule: 'apps/server/src/services/tasks/todos.ts',
      description: 'Todo lifecycle phase transitions',
    }),
    'chief.watches': Object.freeze({
      state: 'chief.watches',
      ownerModule: 'apps/server/src/services/coordinator/watch-store.ts',
      description: 'Coordinator watch subscriptions and settlement',
    }),
    account_holds: Object.freeze({
      state: 'account_holds',
      ownerModule: 'apps/server/src/services/providers/shared-identity-cooldown.ts',
      description: 'Account quota hold and cooldown mutations',
    }),
    plannedScopes: Object.freeze({
      state: 'plannedScopes',
      ownerModule: 'apps/server/src/services/oar/worker-scope-leases.ts',
      description: 'Worker planned scope lease mutations',
    }),
    interaction_card_settlement: Object.freeze({
      state: 'interaction_card_settlement',
      ownerModule: 'apps/server/src/services/coordinator/coordinator-questions.ts',
      description: 'Ask-user and approval interaction card settlement',
    }),
    deleteTodo: Object.freeze({
      state: 'deleteTodo',
      ownerModule: 'apps/server/src/services/tasks/todos.ts',
      description: 'Todo deletion and cascade cleanup',
    }),
    deleteProject: Object.freeze({
      state: 'deleteProject',
      ownerModule: 'apps/server/src/services/projects/projects.ts',
      description: 'Project deletion and cascade cleanup',
    }),
    'OarStreamStore.projection': Object.freeze({
      state: 'OarStreamStore.projection',
      ownerModule: 'apps/server/src/services/oar/oar-stream-store.ts',
      description: 'OAR stream usage and failure projection persistence',
    }),
  });

export interface SingleWriterException {
  readonly state: DurableStateKey;
  readonly filePath: string;
  readonly approvedRef: string;
  readonly expiresAt: string;
  readonly reason: string;
}

export const SINGLE_WRITER_ALLOWLIST: readonly SingleWriterException[] = Object.freeze([]);

export interface AllowlistValidationResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function validateSingleWriterAllowlist(
  entries: readonly SingleWriterException[],
  options: { readonly nowIso: string; readonly maxCount: number },
): AllowlistValidationResult {
  const violations: string[] = [];
  if (entries.length > options.maxCount) {
    violations.push(
      `monotonic ratchet exceeded: ${entries.length} entries > maxCount ${options.maxCount}`,
    );
  }
  const nowMs = Date.parse(`${options.nowIso}T00:00:00Z`);
  for (const entry of entries) {
    if (!durableStateKeySchema.safeParse(entry.state).success) {
      violations.push(`unknown durable state key: ${String(entry.state)}`);
    }
    if (entry.approvedRef.trim().length === 0) {
      violations.push(`${entry.filePath} (${entry.state}): missing owner approvedRef`);
    }
    if (entry.reason.trim().length === 0) {
      violations.push(`${entry.filePath} (${entry.state}): missing reason`);
    }
    if (!ISO_DATE_RE.test(entry.expiresAt)) {
      violations.push(`${entry.filePath} (${entry.state}): invalid expiresAt ${entry.expiresAt}`);
    } else {
      const expMs = Date.parse(`${entry.expiresAt}T23:59:59Z`);
      if (!Number.isFinite(expMs) || (Number.isFinite(nowMs) && expMs < nowMs)) {
        violations.push(`${entry.filePath} (${entry.state}): expired on ${entry.expiresAt}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export const CHAIN_VERIFICATION_MATRIX_PATH = 'scripts/gates/chain-verification-matrix.json';
