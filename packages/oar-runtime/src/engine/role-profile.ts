import type { HarnessRuntime } from '@cairn/shared';
import { verifierDisallowedToolsForRuntime } from '../adapter-helpers.js';
import { ownedDisallowedToolsForRuntime } from '../owned-capabilities.js';

export const AGENT_ROLES = ['coordinator', 'worker', 'helper', 'side_chat', 'oneshot'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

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
}

export const ROLE_PROFILES: Readonly<Record<AgentRole, RoleProfile>> = Object.freeze({
  coordinator: Object.freeze({
    role: 'coordinator' as const,
    toolTier: 'control' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  worker: Object.freeze({
    role: 'worker' as const,
    toolTier: 'workspace' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: true,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  helper: Object.freeze({
    role: 'helper' as const,
    toolTier: 'workspace' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  side_chat: Object.freeze({
    role: 'side_chat' as const,
    toolTier: 'read_only' as const,
    tracksTokenUsage: true as const,
    streamsToStore: true as const,
    supportsSubagents: false,
    supportsHostTools: true,
    defaultTransport: 'unix' as const,
  }),
  oneshot: Object.freeze({
    role: 'oneshot' as const,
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
