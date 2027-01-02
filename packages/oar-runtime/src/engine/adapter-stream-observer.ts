import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type McpStartupStatus,
  mcpStartupOf,
  observeStalls,
  openVoyage,
  type RawEvent,
  type Session,
  type VoyageRecorder,
} from '../harnesses/runtimes.js';
import { createNativeOarQuotaTurnNormalizer } from '../quota/quota-signal-normalizer.js';
import type { OarRuntimeSession } from './adapter-control.js';
import {
  DEFAULT_OAR_STALL_AFTER_MS,
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  type TerminalState,
} from './adapter-helpers.js';
import { mapOarRawEvent, type OarStreamRecordPart } from './stream-mapper.js';

export function attachSessionStreamObserver(params: {
  readonly runtime: NonNullable<OarWorkerRunInput['runtime']>;
  readonly input: OarWorkerRunInput;
  readonly options: OarWorkerAdapterOptions;
  readonly session: OarRuntimeSession;
  readonly enqueueParts: (parts: readonly OarStreamRecordPart[]) => void;
  readonly observeTerminal: (record: RawEvent) => void;
  readonly signalRuntimeTerminal: (state: TerminalState) => void;
  readonly isWarmHolding?: () => boolean;
  readonly onWarmSessionEnded?: () => void;
  readonly onError: (error: unknown) => void;
}): {
  readonly unsubscribe: () => void;
  readonly voyageRecorder: VoyageRecorder | undefined;
} {
  const {
    runtime,
    input,
    options,
    session,
    enqueueParts,
    observeTerminal,
    signalRuntimeTerminal,
    isWarmHolding,
    onWarmSessionEnded,
    onError,
  } = params;

  const reportedMcpFailures = new Map<string, McpStartupStatus>();
  const observeMcpStartup = (record: RawEvent): void => {
    if (record.kind !== 'frame' || record.agentPath.length > 0) return;
    if (!record.body.events.some((event) => event.kind === 'mcp_server_startup')) return;
    const statuses = mcpStartupOf([record], session.id);
    const newlyFailed = new Map<string, McpStartupStatus>();
    for (const [server, status] of statuses) {
      if (status !== 'failed' && status !== 'cancelled') continue;
      if (reportedMcpFailures.get(server) === status) continue;
      reportedMcpFailures.set(server, status);
      newlyFailed.set(server, status);
      enqueueParts([
        {
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event: 'mcp_startup_failed',
            server,
            status,
          },
        },
      ]);
    }
    if (newlyFailed.size > 0) {
      options.onMcpStartupFailure?.(newlyFailed);
    }
  };

  if (session.streamParts !== undefined) {
    const unsubscribe = session.streamParts((parts, terminal) => {
      try {
        enqueueParts(parts);
        const controlTerminal = options.control?.terminalState;
        if (controlTerminal !== undefined) signalRuntimeTerminal(controlTerminal);
        else if (terminal !== undefined) {
          if (isWarmHolding?.() === true) onWarmSessionEnded?.();
          else signalRuntimeTerminal(terminal);
        }
      } catch (error) {
        onError(error);
      }
    });
    return { unsubscribe, voyageRecorder: undefined };
  }

  const stallAfterMs = options.stallAfterMs ?? DEFAULT_OAR_STALL_AFTER_MS;
  const fanOutObservers = new Set<(record: RawEvent) => void>();
  const unused = (): never => {
    throw new Error('observeStalls only reads rawEvents');
  };
  const stallSessionProxy: Session = {
    id: session.id,
    placement: null,
    capabilities: {
      queue: { durable: false },
      attribution: 'none',
      images: false,
    },
    prompt: unused,
    queue: unused,
    abort: unused,
    events: unused,
    model: unused,
    effort: unused,
    serviceTier: unused,
    usage: unused,
    contextUsage: unused,
    status: unused,
    steerOrQueue: unused,
    deliver: unused,
    records: () => [],
    graph: () => ({ nodes: [], edges: [] }),
    dispose: async () => {},
    rawEvents(observer: (record: RawEvent) => void): () => void {
      fanOutObservers.add(observer);
      return () => {
        fanOutObservers.delete(observer);
      };
    },
  };
  const unsubscribeStalls =
    stallAfterMs > 0 && Number.isFinite(stallAfterMs)
      ? observeStalls(stallSessionProxy, {
          stallAfterMs,
          onStall: (info) => {
            enqueueParts([
              {
                at: Date.now(),
                kind: 'lifecycle',
                payload: {
                  event: 'session_stalled',
                  sinceSeq: info.sinceSeq,
                  silentForMs: info.silentForMs,
                  lastRecordKind: info.lastRecordKind,
                },
              },
            ]);
            options.onStall?.(info);
          },
        })
      : undefined;

  let voyageRecorder: VoyageRecorder | undefined;
  const explicitVoyagePath = options.voyagePath?.trim();
  const envVoyageDir = process.env.CAIRN_VOYAGE_DIR?.trim();
  const resolvedVoyagePath =
    explicitVoyagePath && explicitVoyagePath.length > 0
      ? explicitVoyagePath
      : envVoyageDir && envVoyageDir.length > 0
        ? join(envVoyageDir, `${input.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.voyage.jsonl`)
        : undefined;
  if (resolvedVoyagePath !== undefined) {
    try {
      mkdirSync(dirname(resolvedVoyagePath), { recursive: true });
      voyageRecorder = openVoyage(resolvedVoyagePath, {
        runtime,
        ...(input.model !== undefined ? { model: input.model } : {}),
        cwd: input.cwd ?? process.cwd(),
        sessionId: input.sessionId,
        startedAt: Date.now(),
        recorder: 'cairn-oar-worker',
      });
    } catch {
      voyageRecorder = undefined;
    }
  }

  const quotaNormalizer = createNativeOarQuotaTurnNormalizer({
    vendor: runtime,
    model: input.model,
  });
  const unsubscribeRaw = session.rawEvents(
    (record) => {
      try {
        voyageRecorder?.record(record);
        observeMcpStartup(record);
        try {
          options.onRawEvent?.(record);
        } catch {}
        for (const observer of fanOutObservers) {
          observer(record);
        }
        const normalized = quotaNormalizer.processRawEvent(record);
        if (normalized === null) return;
        const mapped = mapOarRawEvent(normalized, {
          hostAnsweredApprovals: session.answerApproval !== undefined,
        });
        enqueueParts(mapped);
        observeTerminal(normalized);
      } catch (error) {
        onError(error);
      }
    },
    { sessionId: session.id, afterSeq: -1 },
  );

  return {
    unsubscribe: () => {
      unsubscribeStalls?.();
      unsubscribeRaw();
    },
    voyageRecorder,
  };
}
