import type {
  AdapterSession,
  AvailableInstallation,
  InstallationSnapshot,
  RawEvent,
  RuntimeEventBody,
  SessionCapabilities,
  SessionOptions,
} from '@botiverse/oar';
import {
  createSessionKernel,
  type HeldInput,
  sealSession,
  withdrawHeld,
  withInputImages,
} from '@botiverse/oar/kernel';
import type {
  OarRuntimeClient,
  OarRuntimeSession,
  OarSessionTerminal,
} from '@cairn/oar-runtime/adapter';
import type { AcpReport } from '@cairn/shared';
import { type AcpRuntimeSession, AcpSessionRuntime, AcpTurnConflictError } from './adapter.js';
import type { AcpAgentCatalogEntry } from './catalog.js';
import { acpConfigPath, acpConfigVersion, loadAcpConfig } from './config.js';
import type { AcpStreamRecordPart } from './translate.js';

const ACP_CAPABILITIES: SessionCapabilities = {
  queue: { durable: false },
  attribution: 'none',
  images: false,
};

interface AcpHeldInput extends HeldInput {
  readonly input: string;
}

/** Presence face of the ACP catalog: one bounded entry per configured agent. */
export function acpPresenceReport(entries: readonly AcpAgentCatalogEntry[]): AcpReport {
  return {
    agents: entries.map((entry) =>
      entry.status === 'available'
        ? {
            id: entry.agentId,
            name: entry.name,
            status: 'available' as const,
            ...modelsOf(entry),
          }
        : {
            id: entry.agentId,
            name: entry.name,
            status: 'unavailable' as const,
            error: entry.error.trim().slice(0, 500) || 'the agent probe failed',
          },
    ),
  };
}

function modelsOf(
  entry: Extract<AcpAgentCatalogEntry, { status: 'available' }>,
): { models: { id: string; name: string }[] } | Record<string, never> {
  const option = entry.configOptions.find((candidate) => candidate.category === 'model');
  const models = (option?.choices ?? []).slice(0, 500).map((choice) => ({
    id: choice.id.slice(0, 256),
    name: choice.name.slice(0, 256),
  }));
  return models.length > 0 ? { models } : {};
}

function terminalOf(part: AcpStreamRecordPart): OarSessionTerminal | undefined {
  const payload = (part.payload ?? {}) as Record<string, unknown>;
  if (payload.event !== 'turn_ended') return undefined;
  if (payload.outcome === 'completed') return { status: 'completed' };
  const detail =
    typeof payload.error === 'string' && payload.error !== ''
      ? payload.error
      : String(payload.stopReason ?? payload.outcome);
  return { status: 'failed', error: `the acp turn did not complete: ${detail}` };
}

function kernelEventsOf(part: AcpStreamRecordPart): RuntimeEventBody[] {
  const payload = (part.payload ?? {}) as Record<string, unknown>;
  if (payload.event !== 'turn_ended') return [];
  if (payload.outcome === 'completed')
    return [{ kind: 'turn_ended', outcome: { kind: 'completed' } }];
  if (payload.outcome === 'aborted') return [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }];
  const reason =
    typeof payload.error === 'string' && payload.error !== ''
      ? payload.error
      : String(payload.stopReason ?? 'failed');
  return [{ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'unknown', reason } }];
}

function createKernelAcpSession(
  acp: AcpRuntimeSession,
  initialParts: readonly AcpStreamRecordPart[],
): { session: OarRuntimeSession; pushRecord: (part: AcpStreamRecordPart) => void } {
  const kernel = createSessionKernel(acp.sessionId);
  const held: AcpHeldInput[] = [];
  let turnInFlight = false;

  const pushRecord = (part: AcpStreamRecordPart): void => {
    kernel.frame(
      { type: 'acp/record', native: part, events: kernelEventsOf(part) },
      { receivedAt: part.at },
    );
  };
  for (const part of initialParts) pushRecord(part);

  const startTurn = (input: string): void => {
    turnInFlight = true;
    void acp.prompt(input).finally(() => {
      turnInFlight = false;
      if (kernel.unreachable() !== null) {
        held.length = 0;
        return;
      }
      const next = held.shift();
      if (next !== undefined) startTurn(next.input);
    });
  };

  const adapterSession: AdapterSession = {
    id: kernel.sessionId,
    capabilities: ACP_CAPABILITIES,
    prompt: (input, options) =>
      kernel.control(
        { kind: 'prompt', input, ...(options?.inputId ? { inputId: options.inputId } : {}) },
        () => {
          if (turnInFlight) {
            return { kind: 'rejected', code: 'busy', reason: new AcpTurnConflictError().message };
          }
          return withInputImages(ACP_CAPABILITIES, options?.images, () => {
            startTurn(input);
            return { kind: 'accepted' };
          });
        },
      ),
    queue: (input, options) =>
      kernel.control(
        { kind: 'queue', input, ...(options?.inputId ? { inputId: options.inputId } : {}) },
        () =>
          withInputImages(ACP_CAPABILITIES, options?.images, () => {
            if (!turnInFlight) {
              startTurn(input);
            } else {
              held.push({ input, inputId: options?.inputId });
            }
            return { kind: 'accepted' };
          }),
      ),
    withdraw: (inputId) =>
      kernel.control({ kind: 'withdraw', inputId }, () => withdrawHeld(held, inputId)),
    abort: () =>
      kernel.control({ kind: 'abort' }, async () => {
        await acp.abort();
        return { kind: 'accepted' };
      }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: () =>
      kernel.dispose(async () => {
        held.length = 0;
        await acp.dispose();
        kernel.processExited(0);
      }),
  };

  const sealed = sealSession(adapterSession);
  const session: OarRuntimeSession = {
    ...sealed,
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

/**
 * The ACP face of the worker runtime factory. The dispatched `model` names the `acp.json` agent
 * id; a machine with exactly one configured agent needs no model. The agent runs in the task cwd.
 */
export function createAcpOarClient(
  runtime: Pick<AcpSessionRuntime, 'catalog' | 'openSession'>,
): OarRuntimeClient {
  return {
    async probeInstallation(): Promise<InstallationSnapshot> {
      const { agents } = await runtime.catalog();
      const usable = agents.find((entry) => entry.status === 'available');
      if (usable === undefined) return { kind: 'not_found' };
      return {
        kind: 'available',
        via: 'executable',
        command: usable.name,
      } satisfies AvailableInstallation;
    },
    async openSession(_installation, options: SessionOptions): Promise<OarRuntimeSession> {
      const { agents } = await runtime.catalog();
      const agentId = options.model ?? (agents.length === 1 ? agents[0]?.agentId : undefined);
      if (agentId === undefined) {
        throw new Error(
          `choose an ACP agent as the model; configured: ${agents.map((a) => a.agentId).join(', ') || '(none)'}`,
        );
      }
      const buffered: AcpStreamRecordPart[] = [];
      let sink: ((part: AcpStreamRecordPart) => void) | undefined;
      const acp = await runtime.openSession({
        agentId,
        cwd: options.cwd,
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
    },
  };
}

/**
 * The machine's ACP runtime over `<cairnHome>/acp.json`. The file is re-read whenever its version
 * token changes, so adding or editing an agent takes effect without a daemon restart; a broken
 * file throws from `catalog()` / `openSession()` with the path in the message.
 */
export function createHomeAcpRuntime(
  cairnHome: string,
): Pick<AcpSessionRuntime, 'catalog' | 'openSession'> {
  const path = acpConfigPath(cairnHome);
  let loaded: { version: string | null; runtime: AcpSessionRuntime } | undefined;
  const current = (): AcpSessionRuntime => {
    const version = acpConfigVersion(path);
    if (loaded === undefined || loaded.version !== version) {
      loaded = {
        version,
        runtime: new AcpSessionRuntime({
          agents: loadAcpConfig(path).agents,
          configVersion: () => acpConfigVersion(path),
        }),
      };
    }
    return loaded.runtime;
  };
  return {
    catalog: () => current().catalog(),
    openSession: (options) => current().openSession(options),
  };
}
