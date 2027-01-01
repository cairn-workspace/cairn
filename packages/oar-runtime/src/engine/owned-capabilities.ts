import type { HarnessRuntime } from '@cairn/shared';
import { resolveOarHarnessRuntime } from '../harnesses/harness-registry.js';
import type { RefusedSessionOptions, Runtime } from '../harnesses/runtimes.js';
import { ACP_ADAPTER_CAPABILITIES } from './session-options.js';

export type CairnOwnedCapabilityId = 'publish_page' | 'schedule' | 'hand_over_file' | 'ask_user';

export type OwnedCapabilityStep =
  'disallow_tool' | 'refuse_permission' | 'prompt_guidance' | 'output_capture';

export interface CairnOwnedCapabilityEntry {
  readonly id: CairnOwnedCapabilityId;
  readonly cairnTool: string;
  readonly harnessToolNames: readonly string[];
  readonly refuseAtPermission: boolean;
  readonly promptRule: string;
}

export interface AdapterCapabilityDeclaration {
  readonly refusedSessionOptions?: Pick<
    RefusedSessionOptions,
    'disallowedTools' | 'appendSystemPrompt' | 'systemPrompt' | 'approvals'
  >;
  readonly supportsPermissionIntercept?: boolean;
}

export interface OwnedCapabilityResolution {
  readonly capability: CairnOwnedCapabilityId;
  readonly step: OwnedCapabilityStep;
  readonly cairnTool: string;
  readonly harnessToolNames: readonly string[];
}

export const CAIRN_OWNED_CAPABILITIES: readonly CairnOwnedCapabilityEntry[] = Object.freeze([
  Object.freeze({
    id: 'publish_page' as const,
    cairnTool: 'cairn_deliver',
    harnessToolNames: Object.freeze([
      'publish',
      'publish_page',
      'deploy_page',
      'share_page',
      'create_web_page',
      'publish_artifact',
      'publish_html',
    ]),
    refuseAtPermission: true,
    promptRule: 'Publish pages and HTML artifacts through Cairn outputs, never a vendor link.',
  }),
  Object.freeze({
    id: 'schedule' as const,
    cairnTool: 'automations',
    harnessToolNames: Object.freeze([
      'schedule',
      'schedule_task',
      'create_schedule',
      'cron',
      'CronCreate',
      'RemoteTrigger',
      'set_reminder',
      'create_reminder',
      'automation_create',
    ]),
    refuseAtPermission: true,
    promptRule:
      'Reminders, recurring jobs, and task waits/timers use Cairn automations or watch, never harness schedule tools.',
  }),
  Object.freeze({
    id: 'hand_over_file' as const,
    cairnTool: 'cairn_deliver',
    harnessToolNames: Object.freeze(['present_files', 'deliver_file', 'export_file', 'share_file']),
    refuseAtPermission: false,
    promptRule: 'Deliver files through Cairn outputs inside the workspace, never outside it.',
  }),
  Object.freeze({
    id: 'ask_user' as const,
    cairnTool: 'ask_user',
    harnessToolNames: Object.freeze([
      'AskUserQuestion',
      'ask_user_question',
      'ask_followup_question',
      'request_user_input',
    ]),
    refuseAtPermission: false,
    promptRule: 'Ask the user through Cairn ask_user.',
  }),
]);

const PERMISSION_REFUSABLE_TOOL_INDEX: ReadonlyMap<string, CairnOwnedCapabilityEntry> = (() => {
  const index = new Map<string, CairnOwnedCapabilityEntry>();
  for (const entry of CAIRN_OWNED_CAPABILITIES) {
    if (!entry.refuseAtPermission) continue;
    for (const toolName of entry.harnessToolNames) {
      index.set(toolName.toLowerCase(), entry);
    }
  }
  return index;
})();

function normalizeToolNameCandidate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const head = trimmed.split(/[\s(:]/, 1)[0] ?? '';
  if (head === '') return null;
  const lowered = head.toLowerCase();
  const mcpParts = lowered.split('__');
  return mcpParts.length >= 3 && mcpParts[0] === 'mcp'
    ? (mcpParts[mcpParts.length - 1] ?? lowered)
    : lowered;
}

export function declareAdapterCapabilities(
  runtime: Pick<Runtime, 'refusedSessionOptions'> | AdapterCapabilityDeclaration | undefined,
): AdapterCapabilityDeclaration {
  if (runtime === undefined) return {};
  const supportsPermissionIntercept =
    'supportsPermissionIntercept' in runtime && runtime.supportsPermissionIntercept === true;
  return {
    ...(runtime.refusedSessionOptions !== undefined
      ? { refusedSessionOptions: runtime.refusedSessionOptions }
      : {}),
    ...(supportsPermissionIntercept ? { supportsPermissionIntercept: true } : {}),
  };
}

export function resolveOwnedCapabilityStep(
  declaration: AdapterCapabilityDeclaration,
  entry: CairnOwnedCapabilityEntry,
): OwnedCapabilityStep {
  const refused = declaration.refusedSessionOptions;
  if (refused?.disallowedTools === undefined && entry.harnessToolNames.length > 0) {
    return 'disallow_tool';
  }
  if (declaration.supportsPermissionIntercept === true && entry.refuseAtPermission) {
    return 'refuse_permission';
  }
  if (refused?.appendSystemPrompt === undefined || refused?.systemPrompt === undefined) {
    return 'prompt_guidance';
  }
  return 'output_capture';
}

export function resolveOwnedCapabilityPolicy(
  declaration: AdapterCapabilityDeclaration,
): readonly OwnedCapabilityResolution[] {
  return CAIRN_OWNED_CAPABILITIES.map((entry) => ({
    capability: entry.id,
    step: resolveOwnedCapabilityStep(declaration, entry),
    cairnTool: entry.cairnTool,
    harnessToolNames: entry.harnessToolNames,
  }));
}

export function ownedDisallowedToolsForDeclaration(
  declaration: AdapterCapabilityDeclaration,
): readonly string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const resolution of resolveOwnedCapabilityPolicy(declaration)) {
    if (resolution.step !== 'disallow_tool') continue;
    for (const toolName of resolution.harnessToolNames) {
      if (seen.has(toolName)) continue;
      seen.add(toolName);
      names.push(toolName);
    }
  }
  return names;
}

export function adapterCapabilitiesForRuntime(
  runtime: HarnessRuntime,
  useBuiltInRuntime = true,
): AdapterCapabilityDeclaration {
  if (!useBuiltInRuntime) return {};
  if (runtime === 'acp') return ACP_ADAPTER_CAPABILITIES;
  return declareAdapterCapabilities(resolveOarHarnessRuntime(runtime));
}

export function ownedDisallowedToolsForRuntime(
  runtime: HarnessRuntime,
  requested?: readonly string[],
  useBuiltInRuntime = true,
): string[] | undefined {
  const declaration = adapterCapabilitiesForRuntime(runtime, useBuiltInRuntime);
  const owned = useBuiltInRuntime ? ownedDisallowedToolsForDeclaration(declaration) : [];
  if (owned.length === 0) {
    return requested !== undefined && requested.length > 0 ? [...new Set(requested)] : undefined;
  }
  return [...new Set([...(requested ?? []), ...owned])];
}

export function ownedPromptGuidanceForDeclaration(
  declaration: AdapterCapabilityDeclaration,
): readonly string[] {
  if (declaration.refusedSessionOptions?.appendSystemPrompt !== undefined) {
    return [];
  }
  const rules: string[] = [];
  for (const entry of CAIRN_OWNED_CAPABILITIES) {
    if (resolveOwnedCapabilityStep(declaration, entry) !== 'prompt_guidance') continue;
    rules.push(entry.promptRule);
  }
  return rules;
}

export function ownedPromptGuidanceForRuntime(
  runtime: HarnessRuntime,
  existingPrompt?: string,
  useBuiltInRuntime = true,
): string | undefined {
  if (!useBuiltInRuntime) return existingPrompt;
  const declaration = adapterCapabilitiesForRuntime(runtime, useBuiltInRuntime);
  const rules = ownedPromptGuidanceForDeclaration(declaration);
  if (rules.length === 0) return existingPrompt;
  const base = existingPrompt ?? '';
  const missing = rules.filter((rule) => !base.includes(rule));
  if (missing.length === 0) return existingPrompt;
  const block = missing.join('\n');
  return base.trim() === '' ? block : `${base}\n\n${block}`;
}

export function ownedFirstTurnPromptGuidanceForDeclaration(
  declaration: AdapterCapabilityDeclaration,
): readonly string[] {
  if (declaration.refusedSessionOptions?.appendSystemPrompt === undefined) {
    return [];
  }
  const rules: string[] = [];
  for (const entry of CAIRN_OWNED_CAPABILITIES) {
    if (resolveOwnedCapabilityStep(declaration, entry) === 'disallow_tool') continue;
    rules.push(entry.promptRule);
  }
  return rules;
}

export function ownedFirstTurnPromptGuidanceForRuntime(
  runtime: HarnessRuntime,
  prompt: string,
  useBuiltInRuntime = true,
): string {
  if (!useBuiltInRuntime) return prompt;
  const declaration = adapterCapabilitiesForRuntime(runtime, useBuiltInRuntime);
  const rules = ownedFirstTurnPromptGuidanceForDeclaration(declaration);
  if (rules.length === 0) return prompt;
  const missing = rules.filter((rule) => !prompt.includes(rule));
  if (missing.length === 0) return prompt;
  const block = missing.join('\n');
  return prompt.trim() === '' ? block : `${block}\n\n${prompt}`;
}

export function matchPermissionRefusableOwnedCapability(
  toolTitle?: string | null,
  toolKind?: string | null,
): CairnOwnedCapabilityEntry | null {
  for (const raw of [toolTitle, toolKind]) {
    const normalized = normalizeToolNameCandidate(raw);
    if (normalized === null) continue;
    const match = PERMISSION_REFUSABLE_TOOL_INDEX.get(normalized);
    if (match !== undefined) return match;
  }
  return null;
}
