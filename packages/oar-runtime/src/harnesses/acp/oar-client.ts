import {
  type AdapterSession,
  type AvailableInstallation,
  defineRuntime,
  type InstallationSnapshot,
  type RawEvent,
  type ReadinessFailedInstallation,
  type Runtime,
  type RuntimeEventBody,
  type Session,
  type SessionCapabilities,
  type SessionOptions,
  type ToolOutputPart,
  type UsageReport,
} from '@botiverse/oar';
import {
  createSessionKernel,
  type HeldInput,
  type LoadedImage,
  sealSession,
  withdrawHeld,
  withInputImages,
} from '@botiverse/oar/kernel';
import { ACP_AUTO_DETECT_PRESETS, type AcpReport, parseAcpWireModel } from '@cairn/shared';
import type {
  OarRuntimeClient,
  OarRuntimeSession,
  OarSessionTerminal,
} from '../../engine/adapter.js';
import { classifyOarFailureClass } from '../../engine/stream-mapper.js';
import { UnsupportedOptionError } from '../runtimes.js';
import { type AcpRuntimeSession, AcpSessionRuntime, AcpTurnConflictError } from './adapter.js';
import type { AcpAgentCatalogEntry } from './catalog.js';
import {
  acpConfigPath,
  acpConfigVersion,
  loadAcpConfig,
  resolveAutoDetectPresetCommand,
  resolveEffectiveAcpAgents,
} from './config.js';
import type { AcpStreamRecordPart } from './translate.js';

interface AcpHeldInput extends HeldInput {
  readonly input: string;
  readonly images?: readonly LoadedImage[];
}

import { ACP_REFUSED_SESSION_OPTIONS } from '../../engine/session-options.js';
import { readAcpToolPermissionPolicy } from './wire-helpers.js';

export { ACP_REFUSED_SESSION_OPTIONS };

export const ACP_MANUAL_COMPACTION = {
  kind: 'unsupported',
  reason: 'ACP v1 has no standard manual compaction method',
} as const;

export function acpPresenceReport(entries: readonly AcpAgentCatalogEntry[]): AcpReport {
  return {
    agents: entries.map((entry) =>
      entry.status === 'available'
        ? {
            id: entry.agentId,
            name: entry.name,
            status: 'available' as const,
            ...(entry.source !== undefined ? { source: entry.source } : {}),
            ...(entry.agentInfo?.version
              ? { version: entry.agentInfo.version.trim().slice(0, 64) }
              : {}),
            ...modelsOf(entry),
          }
        : {
            id: entry.agentId,
            name: entry.name,
            status: 'unavailable' as const,
            ...(entry.source !== undefined ? { source: entry.source } : {}),
            ...(entry.authState !== undefined ? { authState: entry.authState } : {}),
            ...(entry.version !== undefined ? { version: entry.version.slice(0, 64) } : {}),
            error: entry.error.trim().slice(0, 500) || 'the agent probe failed',
          },
    ),
  };
}

function modelsOf(entry: Extract<AcpAgentCatalogEntry, { status: 'available' }>):
  | {
      models: AcpReport['agents'][number] extends infer _A
        ? NonNullable<Extract<AcpReport['agents'][number], { status: 'available' }>['models']>
        : never;
    }
  | Record<string, never> {
  if (entry.models !== undefined && entry.models.length > 0) {
    return {
      models: entry.models.slice(0, 500).map((model) => ({
        id: model.id.slice(0, 256),
        name: model.name.slice(0, 256),
        ...(model.free === true ? { free: true } : {}),
        ...(model.thinkingLevels !== undefined && model.thinkingLevels.length > 0
          ? { thinkingLevels: [...model.thinkingLevels] }
          : {}),
        ...(model.thinkingDefault !== undefined ? { thinkingDefault: model.thinkingDefault } : {}),
      })),
    };
  }
  const option = entry.configOptions.find((candidate) => candidate.category === 'model');
  const models = (option?.choices ?? []).slice(0, 500).map((choice) => ({
    id: choice.id.slice(0, 256),
    name: choice.name.slice(0, 256),
  }));
  return models.length > 0 ? { models } : {};
}

function agentExitDetailsOf(
  part: AcpStreamRecordPart,
): { readonly code: number | null; readonly reason: string } | null {
  const payload = (part.payload ?? {}) as Record<string, unknown>;
  if (payload.event !== 'agent_exited') return null;
  const code = typeof payload.code === 'number' ? payload.code : null;
  const signal =
    typeof payload.signal === 'string' && payload.signal !== '' ? payload.signal : null;
  const spawnError =
    typeof payload.spawnError === 'string' && payload.spawnError !== ''
      ? payload.spawnError
      : undefined;
  const reason =
    spawnError !== undefined
      ? spawnError
      : signal !== null
        ? `signal ${signal}`
        : code !== null
          ? `exit code ${code}`
          : 'process exited unexpectedly';
  return { code, reason };
}

function terminalOf(part: AcpStreamRecordPart): OarSessionTerminal | undefined {
  const exit = agentExitDetailsOf(part);
  if (exit !== null) {
    return {
      status: 'failed',
      error: `the acp agent process exited unexpectedly (${exit.reason})`,
    };
  }
  const payload = (part.payload ?? {}) as Record<string, unknown>;
  if (payload.event !== 'turn_ended') return undefined;
  if (payload.outcome === 'completed') return { status: 'completed' };
  const detail =
    typeof payload.error === 'string' && payload.error !== ''
      ? payload.error
      : String(payload.stopReason ?? payload.outcome);
  return { status: 'failed', error: `the acp turn did not complete: ${detail}` };
}

function serializeToolInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined) return undefined;
  if (typeof rawInput === 'string') return rawInput;
  try {
    return JSON.stringify(rawInput);
  } catch {
    return String(rawInput);
  }
}

function pushTextBlocks(blocks: unknown, out: ToolOutputPart[]): void {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const rec = block as Record<string, unknown>;
    const content =
      typeof rec.content === 'object' && rec.content !== null
        ? (rec.content as Record<string, unknown>)
        : rec;
    if (content.type === 'text' && typeof content.text === 'string') {
      out.push({ type: 'text', text: content.text });
    }
  }
}

function extractToolOutputParts(payload: Record<string, unknown>): ToolOutputPart[] {
  const out: ToolOutputPart[] = [];
  pushTextBlocks(payload.content, out);
  if (
    out.length === 0 &&
    typeof payload.rawOutput === 'object' &&
    payload.rawOutput !== null &&
    !Array.isArray(payload.rawOutput)
  ) {
    pushTextBlocks((payload.rawOutput as Record<string, unknown>).content, out);
  }
  if (out.length === 0 && payload.rawOutput !== undefined) {
    const serialized = serializeToolInput(payload.rawOutput);
    if (serialized !== undefined && serialized !== '') {
      out.push({ type: 'text', text: serialized });
    }
  }
  return out;
}

function extractUsageReport(payload: Record<string, unknown>): UsageReport | null {
  const used = typeof payload.used === 'number' ? payload.used : null;
  const size = typeof payload.size === 'number' ? payload.size : null;
  const context =
    used !== null && size !== null && size > 0
      ? { tokens: used, contextWindow: size, percent: Math.round((used / size) * 100) }
      : undefined;
  const rawTokens =
    typeof payload.tokens === 'object' && payload.tokens !== null
      ? (payload.tokens as Record<string, unknown>)
      : undefined;
  const tokens =
    rawTokens !== undefined &&
    (typeof rawTokens.input === 'number' || typeof rawTokens.output === 'number')
      ? {
          input: typeof rawTokens.input === 'number' ? rawTokens.input : 0,
          output: typeof rawTokens.output === 'number' ? rawTokens.output : 0,
          ...(typeof rawTokens.cacheRead === 'number' ? { cacheRead: rawTokens.cacheRead } : {}),
          ...(typeof rawTokens.cacheWrite === 'number' ? { cacheWrite: rawTokens.cacheWrite } : {}),
        }
      : undefined;
  if (context === undefined && tokens === undefined) return null;
  return {
    ...(context !== undefined ? { context } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

function kernelEventsOf(part: AcpStreamRecordPart): RuntimeEventBody[] {
  const payload = (part.payload ?? {}) as Record<string, unknown>;
  if (part.kind === 'assistant' && typeof payload.text === 'string' && payload.text !== '') {
    return [{ kind: 'text_delta', text: payload.text }];
  }
  if (part.kind === 'thinking' && typeof payload.text === 'string' && payload.text !== '') {
    return [{ kind: 'reasoning', content: { kind: 'text', text: payload.text } }];
  }
  if (part.kind === 'tool') {
    const callId =
      typeof payload.toolCallId === 'string' && payload.toolCallId !== ''
        ? payload.toolCallId
        : 'acp-tool';
    if (payload.stage === 'started') {
      const toolName =
        (typeof payload.title === 'string' && payload.title) ||
        (typeof payload.name === 'string' && payload.name) ||
        (typeof payload.toolKind === 'string' && payload.toolKind) ||
        'tool';
      const input = serializeToolInput(payload.rawInput);
      return [
        {
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          ...(input !== undefined ? { input } : {}),
        },
      ];
    }
    if (payload.stage === 'progress' && payload.rawInput !== undefined) {
      const input = serializeToolInput(payload.rawInput);
      if (input !== undefined) return [{ kind: 'tool_call_input', callId, input }];
    }
    if (payload.stage === 'ended') {
      const content = extractToolOutputParts(payload);
      return [
        {
          kind: 'tool_call_ended',
          callId,
          result: payload.status === 'failed' ? 'failed' : 'ok',
          ...(content.length > 0 ? { content } : {}),
        },
      ];
    }
    return [];
  }
  if (part.kind === 'usage') {
    const usage = extractUsageReport(payload);
    return usage === null ? [] : [{ kind: 'usage', usage }];
  }
  if (payload.event !== 'turn_ended') return [];
  if (payload.outcome === 'completed') {
    return [{ kind: 'turn_ended', outcome: { kind: 'completed' } }];
  }
  if (payload.outcome === 'aborted') {
    return [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }];
  }
  const reason =
    typeof payload.error === 'string' && payload.error !== ''
      ? payload.error
      : String(payload.stopReason ?? 'failed');
  const failure = classifyOarFailureClass({ reason, event: 'turn_ended' });
  return [{ kind: 'turn_ended', outcome: { kind: 'failed', failure, reason } }];
}

const ACP_ABORT_SETTLE_TIMEOUT_MS = 5_000;

function createKernelAcpSession(
  acp: AcpRuntimeSession,
  initialParts: readonly AcpStreamRecordPart[],
): { session: Session & OarRuntimeSession; pushRecord: (part: AcpStreamRecordPart) => void } {
  const kernel = createSessionKernel(acp.sessionId);
  const held: AcpHeldInput[] = [];
  let turnInFlight = false;
  let inFlightPrompt: Promise<void> | null = null;
  let inFlightAbortRequested = false;
  let inFlightTurnEnded = false;
  let waitingPrompts = 0;
  let disposed = false;
  let processExitedRecorded = false;
  const settleCancelWaiters = new Set<() => void>();

  const cancelSettleWaits = (): void => {
    for (const wake of settleCancelWaiters) wake();
    settleCancelWaiters.clear();
  };

  const waitForInFlightSettlement = async (
    target: Promise<void> | null,
    timeoutMs = ACP_ABORT_SETTLE_TIMEOUT_MS,
  ): Promise<void> => {
    if (target === null || disposed || kernel.unreachable() !== null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wakeCancel: (() => void) | undefined;
    try {
      await Promise.race([
        target,
        new Promise<void>((resolve) => {
          wakeCancel = resolve;
          settleCancelWaiters.add(resolve);
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (wakeCancel !== undefined) settleCancelWaiters.delete(wakeCancel);
    }
  };

  const capabilities: SessionCapabilities = {
    queue: { durable: false },
    attribution: 'none',
    images: acp.capabilities.images,
  };

  const pushRecord = (part: AcpStreamRecordPart): void => {
    const events = kernelEventsOf(part);
    if (inFlightPrompt !== null && events.some((event) => event.kind === 'turn_ended')) {
      inFlightTurnEnded = true;
    }
    kernel.frame({ type: 'acp/record', native: part, events }, { receivedAt: part.at });
    const exit = agentExitDetailsOf(part);
    if (exit !== null) {
      held.length = 0;
      cancelSettleWaits();
      if (!processExitedRecorded) {
        processExitedRecorded = true;
        kernel.processExited(exit.code, exit.reason);
      }
    }
  };
  for (const part of initialParts) pushRecord(part);

  const startTurn = (input: string, images?: readonly LoadedImage[]): void => {
    turnInFlight = true;
    inFlightAbortRequested = false;
    inFlightTurnEnded = false;
    const promptImages = images?.map((image) => ({
      path: image.path,
      mediaType: image.mediaType,
      data: image.data,
    }));
    let settled = false;
    let resolveSettled: (() => void) | undefined;
    const settlement = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const finishTurn = (): void => {
      if (settled) return;
      settled = true;
      if (inFlightPrompt === settlement) {
        turnInFlight = false;
        inFlightPrompt = null;
        inFlightAbortRequested = false;
        inFlightTurnEnded = false;
      }
      resolveSettled?.();
    };
    inFlightPrompt = settlement;
    let promptPromise: Promise<unknown>;
    try {
      promptPromise = Promise.resolve(acp.prompt(input, promptImages));
    } catch {
      promptPromise = Promise.resolve(undefined);
    }
    void promptPromise
      .catch(() => undefined)
      .finally(() => {
        const wasAborted = inFlightPrompt === settlement && inFlightAbortRequested;
        finishTurn();
        if (disposed || kernel.unreachable() !== null) {
          held.length = 0;
          return;
        }
        if (!wasAborted && waitingPrompts === 0 && !turnInFlight) {
          const next = held.shift();
          if (next !== undefined) startTurn(next.input, next.images);
        }
      });
  };

  const adapterSession: AdapterSession = {
    id: kernel.sessionId,
    capabilities,
    prompt: (input, options) =>
      kernel.control(
        { kind: 'prompt', input, ...(options?.inputId ? { inputId: options.inputId } : {}) },
        async () => {
          if (turnInFlight && (inFlightAbortRequested || inFlightTurnEnded)) {
            waitingPrompts += 1;
            try {
              await waitForInFlightSettlement(inFlightPrompt);
            } finally {
              waitingPrompts -= 1;
            }
          }
          if (disposed) return { kind: 'rejected', code: 'disposed', reason: 'session disposed' };
          const unreachable = kernel.unreachable();
          if (unreachable !== null) return unreachable;
          if (turnInFlight) {
            return { kind: 'rejected', code: 'busy', reason: new AcpTurnConflictError().message };
          }
          return withInputImages(capabilities, options?.images, (loadedImages) => {
            startTurn(input, loadedImages);
            return { kind: 'accepted' };
          });
        },
      ),
    queue: (input, options) =>
      kernel.control(
        { kind: 'queue', input, ...(options?.inputId ? { inputId: options.inputId } : {}) },
        () =>
          withInputImages(capabilities, options?.images, (loadedImages) => {
            if (!turnInFlight) {
              startTurn(input, loadedImages);
            } else {
              held.push({
                input,
                inputId: options?.inputId,
                ...(loadedImages.length > 0 ? { images: loadedImages } : {}),
              });
            }
            return { kind: 'accepted' };
          }),
      ),
    withdraw: (inputId) =>
      kernel.control({ kind: 'withdraw', inputId }, () => withdrawHeld(held, inputId)),
    abort: () =>
      kernel.control({ kind: 'abort' }, async () => {
        const target = inFlightPrompt;
        if (target !== null) inFlightAbortRequested = true;
        try {
          await acp.abort();
        } catch (error) {
          if (inFlightPrompt === target) inFlightAbortRequested = false;
          throw error;
        }
        await waitForInFlightSettlement(target);
        if (disposed) return { kind: 'rejected', code: 'disposed', reason: 'session disposed' };
        const unreachable = kernel.unreachable();
        if (unreachable !== null) return unreachable;
        return { kind: 'accepted' };
      }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: () =>
      kernel.dispose(
        async () => {
          disposed = true;
          held.length = 0;
          cancelSettleWaits();
          await acp.dispose();
          if (!processExitedRecorded) {
            processExitedRecorded = true;
            kernel.processExited(0);
          }
        },
        async () => {
          disposed = true;
          held.length = 0;
          cancelSettleWaits();
          await acp.dispose();
        },
      ),
  };

  const sealed = sealSession(adapterSession);
  const session: Session & OarRuntimeSession = {
    ...sealed,
    setModel: async (wireModel: string) => {
      const parsed = parseAcpWireModel(wireModel);
      if (parsed === null || parsed.agentId !== acp.agentId) {
        return {
          kind: 'rejected',
          code: 'unsupported',
          reason: `cannot hot-switch from ACP agent ${acp.agentId} to ${wireModel}`,
        };
      }
      const res = await acp.setModel(parsed.modelId ?? parsed.agentId);
      return res.ok
        ? { kind: 'accepted' }
        : { kind: 'rejected', code: 'unsupported', reason: res.reason };
    },
    setEffort: async (effort: string) => {
      const res = await acp.setEffort(effort);
      return res.ok
        ? { kind: 'accepted' }
        : { kind: 'rejected', code: 'unsupported', reason: res.reason };
    },
    streamParts: (observer) =>
      kernel.rawEvents(
        (raw: RawEvent) => {
          if (raw.kind !== 'frame' || raw.body.type !== 'acp/record') return;
          const part = raw.body.native as AcpStreamRecordPart;
          observer([part], terminalOf(part));
        },
        { sessionId: kernel.sessionId, afterSeq: -1 },
      ),
  };
  return { session, pushRecord };
}

async function openKernelAcpSession(
  runtime: Pick<AcpSessionRuntime, 'catalog' | 'openSession'>,
  options: SessionOptions,
): Promise<Session & OarRuntimeSession> {
  if (options.appendSystemPrompt !== undefined && options.appendSystemPrompt.trim() !== '') {
    throw new UnsupportedOptionError(
      'appendSystemPrompt',
      ACP_REFUSED_SESSION_OPTIONS.appendSystemPrompt,
    );
  }
  if (options.disallowedTools !== undefined && options.disallowedTools.length > 0) {
    throw new UnsupportedOptionError(
      'disallowedTools',
      ACP_REFUSED_SESSION_OPTIONS.disallowedTools,
    );
  }
  const { agents } = await runtime.catalog();
  const parsed = parseAcpWireModel(options.model);
  let agentId: string | undefined;
  let modelId: string | undefined;
  if (parsed !== null) {
    if (agents.some((entry) => entry.agentId === parsed.agentId)) {
      agentId = parsed.agentId;
      modelId = parsed.modelId;
    } else {
      const singleAvailable = agents.filter((entry) => entry.status === 'available');
      const single = singleAvailable.length === 1 ? singleAvailable[0] : undefined;
      const hasMatchingModel =
        single !== undefined &&
        options.model !== undefined &&
        (single.models ?? []).some((m) => m.id === options.model);
      if (hasMatchingModel) {
        agentId = single.agentId;
        modelId = options.model;
      } else {
        agentId = parsed.agentId;
        modelId = parsed.modelId;
      }
    }
  } else {
    const available = agents.filter((entry) => entry.status === 'available');
    if (available.length === 1) {
      agentId = available[0]?.agentId;
    } else if (agents.length === 1) {
      agentId = agents[0]?.agentId;
    }
  }
  if (agentId === undefined) {
    throw new Error(
      `choose an ACP agent as the model; configured: ${agents.map((a) => a.agentId).join(', ') || '(none)'}`,
    );
  }
  const buffered: AcpStreamRecordPart[] = [];
  let sink: ((part: AcpStreamRecordPart) => void) | undefined;
  const toolPermissionPolicy = readAcpToolPermissionPolicy(options);
  const acp = await runtime.openSession({
    agentId,
    cwd: options.cwd,
    ...(modelId !== undefined ? { model: modelId } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
    ...(options.resume !== undefined ? { resume: options.resume } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(toolPermissionPolicy !== undefined ? { toolPermissionPolicy } : {}),
    events: {
      onRecord: (part) => {
        if (sink !== undefined) sink(part);
        else buffered.push(part);
      },
    },
  });
  const built = createKernelAcpSession(acp, buffered);
  sink = built.pushRecord;
  return built.session;
}

export function createAcpOarClient(runtime: HomeAcpRuntime): OarRuntimeClient {
  return {
    async probeInstallation(): Promise<InstallationSnapshot> {
      let catalog = await runtime.catalog();
      let usable = catalog.agents.find((entry) => entry.status === 'available');
      if (usable === undefined) {
        runtime.invalidate();
        catalog = await runtime.catalog();
        usable = catalog.agents.find((entry) => entry.status === 'available');
      }
      if (usable !== undefined) {
        return {
          kind: 'available',
          via: 'executable',
          command: usable.name,
          ...(usable.agentInfo?.version ? { version: usable.agentInfo.version } : {}),
        } satisfies AvailableInstallation;
      }
      if (catalog.agents.length === 0) {
        return { kind: 'not_found' };
      }
      const first = catalog.agents[0];
      const reason = catalog.agents
        .map((entry) => {
          const detail =
            entry.status === 'unavailable' && entry.error ? entry.error : 'unavailable';
          return `${entry.agentId}: ${detail}`;
        })
        .join('; ');
      return {
        kind: 'unsupported',
        code: 'readiness_failed',
        via: 'executable',
        command: first?.agentId ?? 'acp',
        reason,
      } satisfies ReadinessFailedInstallation;
    },
    async openSession(_installation, options: SessionOptions): Promise<OarRuntimeSession> {
      return await openKernelAcpSession(runtime, options);
    },
  };
}

export function createAcpOarRuntime(runtime: HomeAcpRuntime): Runtime {
  const client = createAcpOarClient(runtime);
  return defineRuntime({
    id: 'acp',
    brand: { name: 'ACP', icon: null },
    refusedSessionOptions: ACP_REFUSED_SESSION_OPTIONS,
    manualCompaction: ACP_MANUAL_COMPACTION,
    mcpToolsListChanged: 'none',
    sessionCapabilities: () => ({
      steer: false,
      images: false,
      mcpTransports: ['stdio'],
      refusedSessionOptions: ACP_REFUSED_SESSION_OPTIONS,
      manualCompaction: ACP_MANUAL_COMPACTION,
      taskEventTypes: [],
    }),
    installation: () => client.probeInstallation(),
    session: async (_installation, options) => await openKernelAcpSession(runtime, options),
  });
}

export interface HomeAcpRuntimeOptions {
  readonly autoDetect?: boolean;
  readonly resolveCommand?: (command: string, args: readonly string[]) => string | null;
}

export type HomeAcpRuntime = Pick<AcpSessionRuntime, 'catalog' | 'openSession' | 'invalidate'>;

function autoDetectVersionFingerprint(opts: HomeAcpRuntimeOptions): string {
  if (opts.autoDetect === false) return 'off';
  return ACP_AUTO_DETECT_PRESETS.map((preset) => {
    const resolved = resolveAutoDetectPresetCommand(
      preset,
      opts.resolveCommand !== undefined ? { resolveCommand: opts.resolveCommand } : {},
    );
    return `${preset.id}:${resolved ?? 'absent'}`;
  }).join('|');
}

export function createHomeAcpRuntime(
  cairnHome: string,
  opts: HomeAcpRuntimeOptions = {},
): HomeAcpRuntime {
  const path = acpConfigPath(cairnHome);
  let loaded: { version: string; runtime: AcpSessionRuntime } | undefined;
  const currentVersion = () =>
    `${acpConfigVersion(path) ?? 'none'}#${autoDetectVersionFingerprint(opts)}`;
  const current = (): AcpSessionRuntime => {
    const version = currentVersion();
    if (loaded === undefined || loaded.version !== version) {
      const config = loadAcpConfig(path);
      const agents = resolveEffectiveAcpAgents(config, {
        ...(opts.autoDetect !== undefined ? { autoDetect: opts.autoDetect } : {}),
        ...(opts.resolveCommand !== undefined ? { resolveCommand: opts.resolveCommand } : {}),
      });
      loaded = {
        version,
        runtime: new AcpSessionRuntime({
          agents,
          configVersion: currentVersion,
        }),
      };
    }
    return loaded.runtime;
  };
  return {
    catalog: () => current().catalog(),
    openSession: (options) => current().openSession(options),
    invalidate: (agentId) => loaded?.runtime.invalidate(agentId),
  };
}
