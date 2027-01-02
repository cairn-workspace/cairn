import type { SessionOptions } from '@botiverse/oar';
import {
  assertRoleCapability,
  assertRoleTrustTier,
  canWorkerSpawnSubworker,
  DUNE_ROLE_PROFILES,
  DUNE_ROLES,
  type DuneRole,
  type RoleProfile as DuneRoleProfile,
  type HarnessRuntime,
  type OarSessionKind,
  type RoleCapability,
  resolveWorkerRoleProfile,
  roleAllowsTrustTier,
  roleHasCapability,
  WORKER_MAX_SUBWORKER_DEPTH,
} from '@cairn/shared';
import { verifierDisallowedToolsForRuntime } from './adapter-helpers.js';
import {
  ownedDisallowedToolsForRuntime,
  ownedPromptGuidanceForRuntime,
} from './owned-capabilities.js';
import { type OarSessionOpenInput, oarSessionOptions } from './session-options.js';

export const AGENT_ROLES = DUNE_ROLES;
export type AgentRole = DuneRole;

export {
  assertRoleCapability,
  assertRoleTrustTier,
  canWorkerSpawnSubworker,
  type RoleCapability,
  resolveWorkerRoleProfile,
  roleAllowsTrustTier,
  roleHasCapability,
  WORKER_MAX_SUBWORKER_DEPTH,
};

export type AgentToolTier = 'control' | 'workspace' | 'read_only' | 'none';
export type HostToolsTransportKind = 'unix' | 'http';

export interface RoleProfile {
  readonly role: AgentRole;
  readonly toolTier: AgentToolTier;
  readonly tracksTokenUsage: true;
  readonly streamsToStore: true;
  readonly supportsSubagents: boolean;
  readonly canSpawnSubworker: boolean;
  readonly depth: number;
  readonly maxDepth: number;
  readonly supportsHostTools: boolean;
  readonly defaultTransport: HostToolsTransportKind;
  readonly permissions: DuneRoleProfile;
}

export interface GetRoleProfileOptions {
  readonly depth?: number;
  readonly readOnly?: boolean;
}

export const ROLE_PROFILES: Readonly<Record<AgentRole, RoleProfile>> = Object.freeze({
  coordinator: Object.freeze({
    role: 'coordinator' as const,
    permissions: DUNE_ROLE_PROFILES.coordinator,
    toolTier: 'control' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    canSpawnSubworker: false,
    depth: 0,
    maxDepth: 0,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  worker: Object.freeze({
    role: 'worker' as const,
    permissions: DUNE_ROLE_PROFILES.worker,
    toolTier: 'workspace' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: true,
    canSpawnSubworker: true,
    depth: 0,
    maxDepth: WORKER_MAX_SUBWORKER_DEPTH,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  side_chat: Object.freeze({
    role: 'side_chat' as const,
    permissions: DUNE_ROLE_PROFILES.side_chat,
    toolTier: 'read_only' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    canSpawnSubworker: false,
    depth: 0,
    maxDepth: 0,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  oneshot: Object.freeze({
    role: 'oneshot' as const,
    permissions: DUNE_ROLE_PROFILES.oneshot,
    toolTier: 'none' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    canSpawnSubworker: false,
    depth: 0,
    maxDepth: 0,
    supportsHostTools: false,
    defaultTransport: 'unix' as const,
  }),
});

export function getRoleProfile(role: AgentRole, options?: GetRoleProfileOptions): RoleProfile {
  const base = ROLE_PROFILES[role];
  if (!base.canSpawnSubworker || options === undefined) {
    return base;
  }
  const depth = options.depth ?? 0;
  const readOnly = options.readOnly === true;
  if (depth <= 0 && !readOnly) {
    return base;
  }
  const canSpawn = canWorkerSpawnSubworker(depth);
  const permissions = resolveWorkerRoleProfile({ depth, readOnly });
  return Object.freeze({
    ...base,
    permissions,
    toolTier: readOnly ? ('read_only' as const) : ('workspace' as const),
    supportsSubagents: canSpawn,
    canSpawnSubworker: canSpawn,
    depth,
    maxDepth: WORKER_MAX_SUBWORKER_DEPTH,
  });
}

const SESSION_KIND_DEFAULTS: Readonly<
  Record<AgentRole | OarSessionKind, { readonly role: AgentRole; readonly minDepth: number }>
> = Object.freeze({
  coordinator: { role: 'coordinator', minDepth: 0 },
  worker: { role: 'worker', minDepth: 0 },
  helper: { role: 'worker', minDepth: 1 },
  side_chat: { role: 'side_chat', minDepth: 0 },
  oneshot: { role: 'oneshot', minDepth: 0 },
});

function resolveSessionKindProfile(role: AgentRole | OarSessionKind, depth = 0): RoleProfile {
  const mapping = SESSION_KIND_DEFAULTS[role];
  const effectiveDepth = Math.max(mapping.minDepth, depth);
  return effectiveDepth > 0
    ? getRoleProfile(mapping.role, { depth: effectiveDepth })
    : getRoleProfile(mapping.role);
}

export interface ResolveRuntimeToolPolicyOptions {
  readonly readOnly?: boolean;
}

export interface ResolvedRuntimeToolPolicy {
  readonly role: AgentRole;
  readonly runtime: HarnessRuntime;
  readonly toolTier: AgentToolTier;
  readonly readOnly: boolean;
  readonly permissions: DuneRoleProfile;
  readonly disallowedTools: readonly string[];
  readonly sessionDisallowedTools: readonly string[] | undefined;
  readonly preDroppedReason?: string;
  readonly allowRefusedDisallowedTools: boolean;
}

export function resolveRuntimeToolPolicy(
  runtime: HarnessRuntime,
  profile: RoleProfile,
  extraDisallowedTools?: readonly string[],
  useBuiltInRuntime = true,
  options?: ResolveRuntimeToolPolicyOptions,
): ResolvedRuntimeToolPolicy {
  const readOnly = options?.readOnly === true || profile.toolTier === 'read_only';
  if (readOnly) {
    const verifierPlan = verifierDisallowedToolsForRuntime(
      runtime,
      extraDisallowedTools,
      useBuiltInRuntime,
    );
    if (verifierPlan.preDroppedReason !== undefined) {
      return {
        role: profile.role,
        runtime,
        toolTier: profile.toolTier,
        readOnly: true,
        permissions: profile.permissions,
        disallowedTools: [],
        sessionDisallowedTools: undefined,
        preDroppedReason: verifierPlan.preDroppedReason,
        allowRefusedDisallowedTools: true,
      };
    }
    const effective = ownedDisallowedToolsForRuntime(
      runtime,
      verifierPlan.disallowedTools,
      useBuiltInRuntime,
    );
    return {
      role: profile.role,
      runtime,
      toolTier: profile.toolTier,
      readOnly: true,
      permissions: profile.permissions,
      disallowedTools: effective ?? [],
      sessionDisallowedTools: effective,
      allowRefusedDisallowedTools: true,
    };
  }
  if (profile.toolTier === 'none') {
    const explicit =
      extraDisallowedTools !== undefined && extraDisallowedTools.length > 0
        ? [...new Set(extraDisallowedTools)]
        : undefined;
    return {
      role: profile.role,
      runtime,
      toolTier: profile.toolTier,
      readOnly: false,
      permissions: profile.permissions,
      disallowedTools: explicit ?? [],
      sessionDisallowedTools: explicit,
      allowRefusedDisallowedTools: false,
    };
  }
  const ownedOnly = new Set(
    ownedDisallowedToolsForRuntime(runtime, undefined, useBuiltInRuntime) ?? [],
  );
  const effective = ownedDisallowedToolsForRuntime(
    runtime,
    extraDisallowedTools,
    useBuiltInRuntime,
  );
  const hasExplicitCustomExtra =
    extraDisallowedTools?.some((tool) => !ownedOnly.has(tool)) === true;
  return {
    role: profile.role,
    runtime,
    toolTier: profile.toolTier,
    readOnly: false,
    permissions: profile.permissions,
    disallowedTools: effective ?? [],
    sessionDisallowedTools: effective,
    allowRefusedDisallowedTools:
      useBuiltInRuntime && !hasExplicitCustomExtra && effective !== undefined,
  };
}

export interface PrepareRoleSessionOpenInput {
  readonly runtime: HarnessRuntime;
  readonly role: AgentRole;
  readonly roleOptions?: GetRoleProfileOptions;
  readonly sessionInput: Omit<OarSessionOpenInput, 'runtime' | 'ownedPromptGuidance'>;
  readonly mcpServers?: SessionOptions['mcpServers'];
  readonly useBuiltInRuntime?: boolean;
  readonly readOnly?: boolean;
}

export interface PreparedRoleSessionOpen {
  readonly roleProfile: RoleProfile;
  readonly toolPolicy: ResolvedRuntimeToolPolicy;
  readonly effectiveMcpServers: SessionOptions['mcpServers'];
  readonly sessionOptions: SessionOptions;
  readonly allowRefusedDisallowedTools: boolean;
}

export function prepareRoleSessionOpen(
  input: PrepareRoleSessionOpenInput,
): PreparedRoleSessionOpen {
  const useBuiltInRuntime = input.useBuiltInRuntime ?? true;
  const roleProfile = getRoleProfile(input.role, input.roleOptions);
  const toolPolicy = resolveRuntimeToolPolicy(
    input.runtime,
    roleProfile,
    input.sessionInput.disallowedTools,
    useBuiltInRuntime,
    input.readOnly !== undefined ? { readOnly: input.readOnly } : undefined,
  );
  const effectiveDisallowed =
    toolPolicy.sessionDisallowedTools !== undefined
      ? [...toolPolicy.sessionDisallowedTools]
      : undefined;
  const effectiveMcpServers = roleProfile.supportsHostTools ? input.mcpServers : [];
  const ownedPromptGuidance = roleProfile.supportsHostTools
    ? ownedPromptGuidanceForRuntime(
        input.runtime,
        input.sessionInput.appendSystemPrompt,
        useBuiltInRuntime,
      )
    : undefined;
  const { disallowedTools: _rawDisallowedTools, ...sessionWithoutDisallowed } = input.sessionInput;
  const sessionOptions = oarSessionOptions(
    {
      ...sessionWithoutDisallowed,
      runtime: input.runtime,
      ...(ownedPromptGuidance !== undefined ? { ownedPromptGuidance } : {}),
      ...(effectiveDisallowed !== undefined ? { disallowedTools: effectiveDisallowed } : {}),
    },
    effectiveMcpServers,
  );
  return {
    roleProfile,
    toolPolicy,
    effectiveMcpServers,
    sessionOptions,
    allowRefusedDisallowedTools: toolPolicy.allowRefusedDisallowedTools,
  };
}

export function foldsStreamTokenUsageForRole(role: AgentRole | OarSessionKind, depth = 0): boolean {
  const profile = resolveSessionKindProfile(role, depth);
  return profile.tracksTokenUsage && profile.toolTier !== 'control';
}

export function streamViewKindForRole(
  role: AgentRole | OarSessionKind,
  depth = 0,
): 'coordinator' | 'worker' {
  return resolveSessionKindProfile(role, depth).toolTier === 'control' ? 'coordinator' : 'worker';
}

export function isNonSubagentWorkspaceRole(role: AgentRole | OarSessionKind, depth = 0): boolean {
  const profile = resolveSessionKindProfile(role, depth);
  return profile.toolTier === 'workspace' && !profile.supportsSubagents;
}

export function supportsSubagentsForRole(role: AgentRole | OarSessionKind, depth = 0): boolean {
  return resolveSessionKindProfile(role, depth).supportsSubagents;
}

export function isWorkspaceTaskRole(role: AgentRole | OarSessionKind, depth = 0): boolean {
  const profile = resolveSessionKindProfile(role, depth);
  return profile.toolTier === 'workspace' && profile.supportsSubagents;
}

export function traceOwnerKindForRole(
  role: AgentRole | OarSessionKind,
  depth = 0,
): 'task' | 'coordinator' {
  return isWorkspaceTaskRole(role, depth) ? 'task' : 'coordinator';
}
