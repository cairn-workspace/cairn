import type { StreamRecordInput, StreamRecordKind } from '@cairn/shared';

/**
 * Pure translation of ACP v1 protocol events into Cairn stream record parts.
 * The host record pump stamps `oarSeq`; everything here is `Omit<StreamRecordInput, 'oarSeq'>`.
 *
 * Unsupported or unknown protocol payloads map honestly: recognized-but-partial
 * events keep their typed kind, unknown events become `raw` records with the
 * native payload attached.
 */

export type AcpStreamRecordPart = Omit<StreamRecordInput, 'oarSeq'>;

export type AcpPermissionPolicy = 'allow_once' | 'allow_always';

export const ACP_SOURCE = 'acp';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

export interface AcpPermissionRequestView {
  readonly sessionId: string | null;
  readonly toolCallId: string | null;
  readonly toolTitle: string | null;
  readonly toolKind: string | null;
  readonly options: readonly AcpPermissionOption[];
}

export interface AcpPermissionChoice {
  readonly optionId: string;
  readonly kind: string;
}

export interface LooseRecord {
  readonly [key: string]: unknown;
}

export function isLooseRecord(value: unknown): value is LooseRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringAt(value: LooseRecord | undefined, key: string): string | undefined {
  const raw = value?.[key];
  return typeof raw === 'string' ? raw : undefined;
}

export function looseAt(value: LooseRecord | undefined, key: string): LooseRecord | undefined {
  const raw = value?.[key];
  return isLooseRecord(raw) ? raw : undefined;
}

function part(kind: StreamRecordKind, payload: LooseRecord): AcpStreamRecordPart {
  return { at: Date.now(), kind, payload: { source: ACP_SOURCE, ...payload } };
}

function textOfContentBlock(content: unknown): { text?: string; unsupportedType?: string } {
  if (!isLooseRecord(content)) return { unsupportedType: 'unknown' };
  const type = stringAt(content, 'type') ?? 'unknown';
  if (type !== 'text') return { unsupportedType: type };
  return { text: stringAt(content, 'text') ?? '' };
}

/**
 * Pick the option to auto-answer a `session/request_permission` with, honoring
 * the configured policy and falling back to any allow option and finally to the
 * first reject option. `undefined` means the agent offered no options at all.
 */
export function selectAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  policy: AcpPermissionPolicy,
): AcpPermissionChoice | undefined {
  const preferred =
    policy === 'allow_always' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
  for (const kind of preferred) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option !== undefined) return { optionId: option.optionId, kind: option.kind };
  }
  const reject = options.find(
    (candidate) => candidate.kind === 'reject_once' || candidate.kind === 'reject_always',
  );
  if (reject !== undefined) return { optionId: reject.optionId, kind: reject.kind };
  const first = options[0];
  return first === undefined ? undefined : { optionId: first.optionId, kind: first.kind };
}

export function acpPermissionRequestView(params: unknown): AcpPermissionRequestView {
  const root = isLooseRecord(params) ? params : {};
  const toolCall = looseAt(root, 'toolCall');
  const rawOptions = Array.isArray(root.options) ? root.options : [];
  const options = rawOptions.filter(isLooseRecord).map((option) => ({
    optionId: stringAt(option, 'optionId') ?? '',
    name: stringAt(option, 'name') ?? '',
    kind: stringAt(option, 'kind') ?? 'unknown',
  }));
  return {
    sessionId: stringAt(root, 'sessionId') ?? null,
    toolCallId: stringAt(toolCall, 'toolCallId') ?? null,
    toolTitle: stringAt(toolCall, 'title') ?? null,
    toolKind: stringAt(toolCall, 'kind') ?? null,
    options,
  };
}

/** The `approval` record the host stream shows for an auto-answered permission request. */
export function mapAcpPermissionAnswer(args: {
  readonly params: unknown;
  readonly choice: AcpPermissionChoice | undefined;
  readonly policy: AcpPermissionPolicy;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  const view = acpPermissionRequestView(args.params);
  return part('approval', {
    event: 'request_permission',
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    toolCallId: view.toolCallId,
    ...(view.toolTitle !== null ? { title: view.toolTitle } : {}),
    ...(view.toolKind !== null ? { toolKind: view.toolKind } : {}),
    options: view.options,
    policy: args.policy,
    outcome:
      args.choice === undefined
        ? { outcome: 'cancelled', reason: 'the agent offered no permission options' }
        : { outcome: 'selected', ...args.choice },
    answered: true,
  });
}

/** The `question` record for an agent `ask_user` extension request. */
export function mapAcpQuestion(args: {
  readonly method: string;
  readonly params: unknown;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  const root = isLooseRecord(args.params) ? args.params : {};
  const text =
    stringAt(root, 'text') ?? stringAt(root, 'prompt') ?? stringAt(root, 'message') ?? '';
  return part('question', {
    event: 'ask_user',
    method: args.method,
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    ...(text !== '' ? { text } : {}),
    params: args.params,
  });
}

/** The `error` record for a client method the thin adapter does not implement. */
export function mapAcpUnsupportedClientMethod(args: {
  readonly method: string;
  readonly code: number;
  readonly message: string;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  return part('error', {
    event: 'unsupported_client_method',
    method: args.method,
    code: args.code,
    message: args.message,
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
  });
}

function mapToolCall(
  update: LooseRecord,
  stage: 'started' | 'progress' | 'ended',
): AcpStreamRecordPart {
  const status = stringAt(update, 'status');
  return part('tool', {
    event: 'tool_call',
    stage,
    toolCallId: stringAt(update, 'toolCallId') ?? '',
    ...(stringAt(update, 'title') !== undefined ? { title: stringAt(update, 'title') } : {}),
    ...(stringAt(update, 'name') !== undefined ? { name: stringAt(update, 'name') } : {}),
    ...(stringAt(update, 'kind') !== undefined ? { toolKind: stringAt(update, 'kind') } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
    ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
  });
}

function mapContentChunk(
  update: LooseRecord,
  kind: StreamRecordKind,
  event: 'text_delta' | 'reasoning',
): AcpStreamRecordPart | undefined {
  const content = textOfContentBlock(update.content);
  if (content.text === undefined) {
    // Non-text content (image/audio/resource) is recorded raw, not dropped.
    return part('raw', {
      event,
      unsupportedContent: content.unsupportedType,
      native: update.content,
    });
  }
  return part(kind, { event, text: content.text });
}

function mapKnownUpdate(update: LooseRecord, event: string): AcpStreamRecordPart | undefined {
  switch (event) {
    case 'agent_message_chunk':
      return mapContentChunk(update, 'assistant', 'text_delta');
    case 'agent_thought_chunk':
      return mapContentChunk(update, 'thinking', 'reasoning');
    case 'tool_call':
      return mapToolCall(update, 'started');
    case 'tool_call_update': {
      const status = stringAt(update, 'status');
      const stage =
        status === 'completed' || status === 'failed' ? ('ended' as const) : ('progress' as const);
      return mapToolCall(update, stage);
    }
    case 'usage_update': {
      const cost = looseAt(update, 'cost');
      return part('usage', {
        event,
        used: typeof update.used === 'number' ? update.used : null,
        size: typeof update.size === 'number' ? update.size : null,
        ...(cost !== undefined ? { cost: { amount: cost.amount, currency: cost.currency } } : {}),
      });
    }
    case 'current_mode_update':
      return part('lifecycle', {
        event,
        currentModeId: stringAt(update, 'currentModeId') ?? null,
      });
    case 'config_option_update':
    case 'session_info_update':
    case 'available_commands_update':
    case 'plan':
    case 'compaction_update':
    case 'compaction_summary_chunk':
    case 'notice':
      return part('lifecycle', { event, native: update });
    default:
      return undefined;
  }
}

/**
 * Convert one `session/update` notification into its stream records. Unknown
 * update kinds surface as `raw` records with the native payload — nothing an
 * agent streams is silently dropped.
 */
export function mapAcpSessionUpdate(args: {
  readonly update: unknown;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  const update = isLooseRecord(args.update) ? args.update : {};
  const event = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : 'unknown_update';
  const mapped = mapKnownUpdate(update, event);
  const payload = {
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
  };
  if (mapped !== undefined) {
    return { ...mapped, payload: { ...payload, ...(mapped.payload as LooseRecord) } };
  }
  return part('raw', { event: 'session_update', sessionUpdate: event, native: update, ...payload });
}

/** The `lifecycle` record emitted once `initialize` + `session/new` succeeded. */
export function mapAcpSessionOpened(args: {
  readonly agentId: string;
  readonly runtimeSessionId: string;
  readonly agentPid: number | undefined;
  readonly protocolVersion: number;
}): AcpStreamRecordPart {
  return part('lifecycle', {
    event: 'opened',
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    ...(args.agentPid !== undefined ? { agentPid: args.agentPid } : {}),
    protocolVersion: args.protocolVersion,
  });
}

/** The `lifecycle` record for an owner-requested abort of the running turn. */
export function mapAcpAbortRequested(args: {
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  return part('lifecycle', {
    event: 'abort_requested',
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
  });
}

/** The `lifecycle` record for a disposed session (process exit details included). */
export function mapAcpDisposed(args: {
  readonly agentId: string;
  readonly runtimeSessionId: string;
  readonly code: number | null;
  readonly signal: string | null;
}): AcpStreamRecordPart {
  return part('lifecycle', {
    event: 'disposed',
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    code: args.code,
    signal: args.signal,
  });
}

/** The `error` record for an agent process that died with a turn in flight. */
export function mapAcpAgentExited(args: {
  readonly agentId: string;
  readonly runtimeSessionId: string;
  readonly code: number | null;
  readonly signal: string | null;
  readonly spawnError?: string;
}): AcpStreamRecordPart {
  return part('error', {
    event: 'agent_exited',
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    code: args.code,
    signal: args.signal,
    ...(args.spawnError !== undefined ? { spawnError: args.spawnError } : {}),
  });
}

/** `session/update` notifications map through their typed mappers; anything else stays raw. */
export function mapAcpAgentNotification(args: {
  readonly method: string;
  readonly params: unknown;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  if (args.method === 'session/update') {
    const params = isLooseRecord(args.params) ? args.params : {};
    return mapAcpSessionUpdate({
      update: params.update ?? args.params,
      agentId: args.agentId,
      runtimeSessionId: args.runtimeSessionId,
    });
  }
  return part('raw', {
    event: 'agent_notification',
    method: args.method,
    params: args.params,
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
  });
}

/** The `lifecycle` record that closes a prompt turn. */
export function mapAcpTurnEnded(args: {
  readonly outcome: 'completed' | 'aborted' | 'failed';
  readonly stopReason?: string;
  readonly error?: string;
  readonly agentId: string;
  readonly runtimeSessionId: string;
}): AcpStreamRecordPart {
  const error = args.error;
  return part(args.outcome === 'failed' ? 'error' : 'lifecycle', {
    event: 'turn_ended',
    outcome: args.outcome,
    agentId: args.agentId,
    runtimeSessionId: args.runtimeSessionId,
    ...(args.stopReason !== undefined ? { stopReason: args.stopReason } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}
