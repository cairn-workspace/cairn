import {
  assertRoleCapability,
  assertRoleTrustTier,
  DUNE_ROLE_PROFILES,
  DUNE_ROLES,
  type DuneRole,
  type RoleProfile as DuneRoleProfile,
  type HarnessRuntime,
  type RoleCapability,
  roleAllowsTrustTier,
  roleHasCapability,
} from '@cairn/shared';
import { verifierDisallowedToolsForRuntime } from './adapter-helpers.js';
import { ownedDisallowedToolsForRuntime } from './owned-capabilities.js';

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
  helper: Object.freeze({
    role: 'helper' as const,
    permissions: DUNE_ROLE_PROFILES.helper,
    toolTier: 'workspace' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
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

export function getRoleProfile(role: AgentRole): RoleProfile {
  return ROLE_PROFILES[role];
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

export function foldsStreamTokenUsageForRole(role: AgentRole): boolean {
  const profile = getRoleProfile(role);
  return profile.tracksTokenUsage && profile.toolTier !== 'control';
}

export function streamViewKindForRole(role: AgentRole): 'coordinator' | 'worker' {
  return getRoleProfile(role).toolTier === 'control' ? 'coordinator' : 'worker';
}

export function isNonSubagentWorkspaceRole(role: AgentRole): boolean {
  const profile = getRoleProfile(role);
  return profile.toolTier === 'workspace' && !profile.supportsSubagents;
}

export function supportsSubagentsForRole(role: AgentRole): boolean {
  return getRoleProfile(role).supportsSubagents;
}

export function isWorkspaceTaskRole(role: AgentRole): boolean {
  const profile = getRoleProfile(role);
  return profile.toolTier === 'workspace' && profile.supportsSubagents;
}

export function traceOwnerKindForRole(role: AgentRole): 'task' | 'coordinator' {
  return isWorkspaceTaskRole(role) ? 'task' : 'coordinator';
}
