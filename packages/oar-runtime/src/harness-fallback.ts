import {
  installedSessionCapabilities,
  type ManualCompaction,
  type SessionCapabilityDeclaration,
} from '@botiverse/oar/capabilities';
import { getOarHarnessDescriptor, type HarnessRuntime } from '@cairn/shared';
import type { AvailableInstallation, Runtime } from './runtimes.js';

export type { ManualCompaction, SessionCapabilityDeclaration };

export type ContextCompactionPlan =
  { readonly route: 'native' } | { readonly route: 'handoff'; readonly reason: string };

export function planContextCompaction(
  manualCompaction: ManualCompaction | undefined,
  session: { readonly canCompact: boolean },
): ContextCompactionPlan {
  if (manualCompaction === undefined) return { route: 'handoff', reason: 'unmeasured' };
  if (manualCompaction.kind === 'unsupported') {
    return { route: 'handoff', reason: `unsupported: ${manualCompaction.reason}` };
  }
  return session.canCompact
    ? { route: 'native' }
    : { route: 'handoff', reason: 'session_has_no_compact' };
}

export type HarnessControl =
  | 'model_switch'
  | 'thinking_depth'
  | 'side_question'
  | 'mcp'
  | 'steer'
  | 'compaction'
  | 'system_prompt';

export type HarnessControlMode =
  | 'native'
  | 'cold_reopen'
  | 'queued_turn'
  | 'isolated_read_only'
  | 'credential_free_bridge'
  | 'handoff'
  | 'inline_first_turn'
  | 'unavailable';

export interface HarnessDegradation {
  readonly control: HarnessControl;
  readonly mode: HarnessControlMode;
  readonly reason: string;
}

export interface HarnessDegradationInput {
  readonly runtime: HarnessRuntime;
  readonly supportsModelSelection?: boolean;
  readonly declaration: SessionCapabilityDeclaration | undefined;
  readonly session: { readonly canSteer: boolean; readonly canCompact: boolean };
  readonly droppedOptions: readonly string[];
}

export function planHarnessDegradations(input: HarnessDegradationInput): HarnessDegradation[] {
  const declaration = input.declaration ?? {};
  const refused = declaration.refusedSessionOptions ?? {};
  const picksModels =
    input.supportsModelSelection ?? getOarHarnessDescriptor(input.runtime).supportsModelSelection;
  const modelSwitch: HarnessDegradation = picksModels
    ? {
        control: 'model_switch',
        mode: 'cold_reopen',
        reason: 'OAR has no live model switch; the native session reopens with the new model',
      }
    : {
        control: 'model_switch',
        mode: 'unavailable',
        reason: `${input.runtime} chooses its own model`,
      };
  const thinkingDepth: HarnessDegradation = !picksModels
    ? {
        control: 'thinking_depth',
        mode: 'unavailable',
        reason: `${input.runtime} chooses its own reasoning effort`,
      }
    : {
        control: 'thinking_depth',
        mode: 'cold_reopen',
        reason:
          refused.effortFallback !== undefined
            ? `effort applies on reopen, exact levels only (${refused.effortFallback})`
            : 'effort applies when the native session reopens',
      };
  const sideQuestion: HarnessDegradation =
    declaration.sideQuestion === true
      ? { control: 'side_question', mode: 'native', reason: 'native side question' }
      : {
          control: 'side_question',
          mode: 'isolated_read_only',
          reason: 'no native side question; answered via cache-safe isolated read-only call',
        };
  const mcpRefusal =
    refused.mcpServers ??
    (declaration.mcpTransports !== undefined && declaration.mcpTransports.length === 0
      ? 'no MCP transport'
      : undefined);
  const mcp: HarnessDegradation =
    mcpRefusal !== undefined
      ? { control: 'mcp', mode: 'unavailable', reason: mcpRefusal }
      : refused.mcpServerCredentials !== undefined
        ? {
            control: 'mcp',
            mode: 'credential_free_bridge',
            reason: `credentials travel by env: ${refused.mcpServerCredentials}`,
          }
        : { control: 'mcp', mode: 'native', reason: 'native MCP servers' };
  const steer: HarnessDegradation = input.session.canSteer
    ? { control: 'steer', mode: 'native', reason: 'native steer' }
    : { control: 'steer', mode: 'queued_turn', reason: 'no native steer; input queues' };
  const compactionPlan = planContextCompaction(declaration.manualCompaction, {
    canCompact: input.session.canCompact,
  });
  const compaction: HarnessDegradation =
    compactionPlan.route === 'native'
      ? { control: 'compaction', mode: 'native', reason: 'native manual compaction' }
      : {
          control: 'compaction',
          mode: 'handoff',
          reason: `MEMORY.md flush + state handoff + fresh session (${compactionPlan.reason})`,
        };
  const promptRefusal =
    refused.appendSystemPrompt ??
    (input.droppedOptions.includes('appendSystemPrompt') ? 'refused at open' : undefined);
  const systemPrompt: HarnessDegradation =
    promptRefusal !== undefined
      ? {
          control: 'system_prompt',
          mode: 'inline_first_turn',
          reason: `appendSystemPrompt ${promptRefusal}; sent with the first turn`,
        }
      : { control: 'system_prompt', mode: 'native', reason: 'native appendSystemPrompt' };
  return [modelSwitch, thinkingDepth, sideQuestion, mcp, steer, compaction, systemPrompt];
}

export function declaredSessionCapabilities(
  runtime: Partial<
    Pick<Runtime, 'refusedSessionOptions' | 'manualCompaction' | 'sessionCapabilities'>
  >,
  installation: AvailableInstallation,
): SessionCapabilityDeclaration {
  return installedSessionCapabilities(
    runtime as Parameters<typeof installedSessionCapabilities>[0],
    installation,
  );
}

export function supportsNativeSideQuestion(
  runtime: Partial<
    Pick<
      Runtime,
      'id' | 'sideQuestion' | 'refusedSessionOptions' | 'manualCompaction' | 'sessionCapabilities'
    >
  >,
  installation: AvailableInstallation,
): boolean {
  if (typeof runtime.sideQuestion !== 'function') return false;
  return declaredSessionCapabilities(runtime, installation).sideQuestion === true;
}

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]*(length|window)[_\s-]*(exceeded|overflow)|context_overflow|prompt is too long|maximum context length|too many tokens|input is too long/i;

export function isContextOverflowError(error: string | undefined): boolean {
  return error !== undefined && CONTEXT_OVERFLOW_RE.test(error);
}
