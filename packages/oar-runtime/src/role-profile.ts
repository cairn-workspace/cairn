import type { HarnessRuntime } from '@cairn/shared';
import { ownedDisallowedToolsForRuntime } from './owned-capabilities.js';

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

export interface ResolvedRuntimeToolPolicy {
  readonly role: AgentRole;
  readonly runtime: HarnessRuntime;
  readonly toolTier: AgentToolTier;
  readonly disallowedTools: readonly string[];
}

export function resolveRuntimeToolPolicy(
  runtime: HarnessRuntime,
  profile: RoleProfile,
  extraDisallowedTools?: readonly string[],
  useBuiltInRuntime = true,
): ResolvedRuntimeToolPolicy {
  const disallowed =
    ownedDisallowedToolsForRuntime(runtime, extraDisallowedTools, useBuiltInRuntime) ?? [];
  return {
    role: profile.role,
    runtime,
    toolTier: profile.toolTier,
    disallowedTools: disallowed,
  };
}
