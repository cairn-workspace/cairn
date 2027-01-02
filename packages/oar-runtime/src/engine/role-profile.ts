import type { SessionOptions } from '@botiverse/oar';
import {
  assertRoleCapability,
  assertRoleTrustTier,
  DUNE_ROLE_PROFILES,
  DUNE_ROLES,
  type DuneRole,
  type RoleProfile as DuneRoleProfile,
  type HarnessRuntime,
  type OarSessionKind,
  type RoleCapability,
  roleAllowsTrustTier,
  roleHasCapability,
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
  type RoleCapability,
  roleAllowsTrustTier,
  roleHasCapability,
};

export type AgentToolTier = 'control' | 'workspace' | 'read_only' | 'none';
export type HostToolsTransportKind = 'unix' | 'http';

export interface RoleProfile {
  readonly role: AgentRole;
  readonly toolTier: AgentToolTier;
  readonly tracksTokenUsage: true;
  readonly streamsToStore: true;
  readonly supportsSubagents: boolean;
  readonly supportsHostTools: boolean;
  readonly defaultTransport: HostToolsTransportKind;
  readonly permissions: DuneRoleProfile;
}

export interface GetRoleProfileOptions {
  readonly readOnly?: boolean;
}

const READONLY_WORKER_PERMISSIONS: DuneRoleProfile = Object.freeze({
  ...DUNE_ROLE_PROFILES.worker,
  label: 'Worker (read-only)',
  canWriteWorkspace: false,
  canAskOwner: false,
  allowedTrustTiers: Object.freeze(['read_only'] as const),
});

export const ROLE_PROFILES: Readonly<Record<AgentRole, RoleProfile>> = Object.freeze({
  coordinator: Object.freeze({
    role: 'coordinator' as const,
    permissions: DUNE_ROLE_PROFILES.coordinator,
    toolTier: 'control' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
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
    supportsHostTools: false,
    defaultTransport: 'unix' as const,
  }),
});

const READONLY_WORKER_ROLE_PROFILE: RoleProfile = Object.freeze({
  ...ROLE_PROFILES.worker,
  permissions: READONLY_WORKER_PERMISSIONS,
  toolTier: 'read_only' as const,
  supportsSubagents: false,
});

const HISTORICAL_HELPER_ROLE_PROFILE: RoleProfile = Object.freeze({
  ...ROLE_PROFILES.worker,
  supportsSubagents: false,
});

export function getRoleProfile(role: AgentRole, options?: GetRoleProfileOptions): RoleProfile {
  const base = ROLE_PROFILES[role];
  if (base.toolTier === 'workspace' && options?.readOnly === true) {
    return READONLY_WORKER_ROLE_PROFILE;
  }
  return base;
}

const SESSION_KIND_PROFILES: Readonly<Record<AgentRole | OarSessionKind, RoleProfile>> =
  Object.freeze({
    coordinator: ROLE_PROFILES.coordinator,
    worker: ROLE_PROFILES.worker,
    helper: HISTORICAL_HELPER_ROLE_PROFILE,
    side_chat: ROLE_PROFILES.side_chat,
    oneshot: ROLE_PROFILES.oneshot,
  });

function resolveSessionKindProfile(role: AgentRole | OarSessionKind): RoleProfile {
  return SESSION_KIND_PROFILES[role];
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

export function foldsStreamTokenUsageForRole(role: AgentRole | OarSessionKind): boolean {
  const profile = resolveSessionKindProfile(role);
  return profile.tracksTokenUsage && profile.toolTier !== 'control';
}

export function streamViewKindForRole(role: AgentRole | OarSessionKind): 'coordinator' | 'worker' {
  return resolveSessionKindProfile(role).toolTier === 'control' ? 'coordinator' : 'worker';
}

export function isNonSubagentWorkspaceRole(role: AgentRole | OarSessionKind): boolean {
  const profile = resolveSessionKindProfile(role);
  return profile.toolTier === 'workspace' && !profile.supportsSubagents;
}

export function supportsSubagentsForRole(role: AgentRole | OarSessionKind): boolean {
  return resolveSessionKindProfile(role).supportsSubagents;
}

export function isWorkspaceTaskRole(role: AgentRole | OarSessionKind): boolean {
  const profile = resolveSessionKindProfile(role);
  return profile.toolTier === 'workspace' && profile.supportsSubagents;
}

export function traceOwnerKindForRole(role: AgentRole | OarSessionKind): 'task' | 'coordinator' {
  return isWorkspaceTaskRole(role) ? 'task' : 'coordinator';
}
