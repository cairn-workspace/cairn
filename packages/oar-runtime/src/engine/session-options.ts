import type { OpenStep, SessionFork, SessionOptions } from '@botiverse/oar';
import {
  type HarnessRuntime,
  resolveServiceTierFromOptions,
  type ServiceTier,
} from '@cairn/shared';
import { sanitizeWorkerEnvironment } from '@cairn/shared/shell-env';
import type { CredentialFreeStdioMcpServer, PlainTextMcpConfigRuntime } from '../mcp/mcp.js';

/** Claude Code defers MCP tools behind its own tool search once they exceed 5% of context. */
export const CLAUDE_TOOL_SEARCH_MODE = 'true';

/** Default in-memory raw-record retention cap per OAR session (16 MiB) to bound daemon RAM on long tasks. */
export const DEFAULT_OAR_RETAINED_BYTES = 16 * 1024 * 1024;

export const ACP_REFUSED_SESSION_OPTIONS = {
  appendSystemPrompt: 'ACP v1 has no native appendSystemPrompt channel',
  disallowedTools: 'ACP adapter does not enforce tool denylists',
  systemPrompt: 'ACP v1 has no native systemPrompt channel',
} as const;

export const ACP_ADAPTER_CAPABILITIES = {
  refusedSessionOptions: ACP_REFUSED_SESSION_OPTIONS,
  supportsPermissionIntercept: true,
} as const;

export interface OarWorkerSessionOpenInput<
  Runtime extends HarnessRuntime | undefined = HarnessRuntime | undefined,
> {
  readonly cwd: string;
  /**
   * Append-only project context forwarded from the dispatched worker event.
   * OAR workers only ever receive appended context; the base system prompt is
   * never replaced.
   */
  readonly appendSystemPrompt?: string;
  readonly ownedPromptGuidance?: string;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly model?: string;
  readonly effort?: string;
  readonly serviceTier?: ServiceTier;
  readonly serviceTierFallback?: 'default';
  readonly fastMode?: boolean;
  readonly runtime?: Runtime;
  readonly hasDeferredMcpTools?: boolean;
  readonly disallowedTools?: readonly string[];
  readonly userConfiguration?: SessionOptions['userConfiguration'];
  /** Optional human-readable task/session name surfaced in native runtime UIs (OAR O7). */
  readonly name?: string;
  /** Terminate subprocesses spawned during a turn when aborted (OAR O4; defaults to true). */
  readonly endTurnProcessesOnAbort?: boolean;
  /** Lower native background auto-memory defaults to off (OAR O9; defaults to 'off'). */
  readonly nativeMemoryDefault?: 'off' | false;
  readonly sessionLogUpload?: 'off' | false;
  readonly modelRequests?: 'latest' | false;
  readonly userQuestions?: 'host' | false;
  readonly resume?: string;
  readonly fork?: SessionFork;
  /** Bound in-memory record retention bytes (OAR O5; defaults to 16 MiB). */
  readonly retainedBytes?: number;
  readonly onOpenStep?: (step: OpenStep) => unknown;
}

/**
 * The worker loop's open face: the exact `SessionOptions` an OAR worker opens
 * with. Keeping the shape here makes the dispatch -> machine SSE -> daemon ->
 * runtime path carry `appendSystemPrompt`, `model`, `userConfiguration`, and
 * sanitized `env` in one typed place.
 */
export type SessionMcpServersForRuntime<Runtime extends HarnessRuntime | undefined> =
  Runtime extends PlainTextMcpConfigRuntime
    ? readonly CredentialFreeStdioMcpServer[]
    : SessionOptions['mcpServers'];

export function oarWorkerSessionOptions<
  Runtime extends HarnessRuntime | undefined = HarnessRuntime | undefined,
>(
  input: OarWorkerSessionOpenInput<Runtime>,
  mcpServers: SessionMcpServersForRuntime<Runtime> | undefined,
): SessionOptions {
  const env = {
    OLDPWD: null,
    PWD: null,
    ...(input.runtime === 'claude' && input.hasDeferredMcpTools !== false
      ? { ENABLE_TOOL_SEARCH: CLAUDE_TOOL_SEARCH_MODE }
      : {}),
    ...sanitizeWorkerEnvironment(process.env, input.env),
  };
  const userConfiguration = input.userConfiguration;
  const endTurnProcessesOnAbort = input.endTurnProcessesOnAbort ?? true;
  const nativeMemoryDefault = input.nativeMemoryDefault === false ? undefined : 'off';
  const sessionLogUpload = input.sessionLogUpload === false ? undefined : 'off';
  const modelRequests = input.modelRequests === false ? undefined : 'latest';
  const userQuestions = input.userQuestions === false ? undefined : 'host';
  const trimmedResume =
    typeof input.resume === 'string' && input.resume.trim() !== ''
      ? input.resume.trim()
      : undefined;
  const retainedBytes = input.retainedBytes ?? DEFAULT_OAR_RETAINED_BYTES;
  const serviceTier = resolveServiceTierFromOptions({
    serviceTier: input.serviceTier,
    fastMode: input.fastMode,
  });
  const trimmedName =
    typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : undefined;
  return {
    cwd: input.cwd,
    ...(mcpServers !== undefined && mcpServers.length > 0 ? { mcpServers } : {}),
    ...(input.ownedPromptGuidance !== undefined
      ? { appendSystemPrompt: input.ownedPromptGuidance }
      : input.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: input.appendSystemPrompt }
        : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(input.serviceTierFallback !== undefined
      ? { serviceTierFallback: input.serviceTierFallback }
      : {}),
    ...(input.disallowedTools !== undefined && input.disallowedTools.length > 0
      ? { disallowedTools: [...input.disallowedTools] }
      : {}),
    ...(userConfiguration !== undefined ? { userConfiguration } : {}),
    ...(trimmedName !== undefined ? { name: trimmedName } : {}),
    ...(endTurnProcessesOnAbort ? { endTurnProcessesOnAbort: true } : {}),
    ...(nativeMemoryDefault !== undefined ? { nativeMemoryDefault } : {}),
    ...(sessionLogUpload !== undefined ? { sessionLogUpload } : {}),
    ...(modelRequests !== undefined ? { modelRequests } : {}),
    ...(userQuestions !== undefined ? { userQuestions } : {}),
    ...(trimmedResume !== undefined ? { resume: trimmedResume } : {}),
    ...(input.fork !== undefined ? { fork: input.fork } : {}),
    ...(retainedBytes > 0 ? { retainedBytes } : {}),
    ...(input.onOpenStep !== undefined ? { telemetry: { onOpenStep: input.onOpenStep } } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export type OarSessionOpenInput = OarWorkerSessionOpenInput;
export { oarWorkerSessionOptions as oarSessionOptions };
