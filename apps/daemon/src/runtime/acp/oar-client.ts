import type { AvailableInstallation, InstallationSnapshot, SessionOptions } from '@botiverse/oar';
import type {
  OarControlOutcome,
  OarDeliverResult,
  OarRuntimeClient,
  OarRuntimeSession,
  OarSessionTerminal,
} from '@cairn/oar-runtime/adapter';
import type { OarStreamRecordPart } from '@cairn/oar-runtime/stream-mapper';
import type { AcpReport } from '@cairn/shared';
import { type AcpRuntimeSession, AcpSessionRuntime, AcpTurnConflictError } from './adapter.js';
import type { AcpAgentCatalogEntry } from './catalog.js';
import { acpConfigPath, acpConfigVersion, loadAcpConfig } from './config.js';
import type { AcpStreamRecordPart } from './translate.js';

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

const ACCEPTED: OarControlOutcome = { kind: 'accepted' };

/**
 * One ACP agent session behind the OAR worker loop. ACP records are already stream parts, so the
 * session exposes `streamParts` (with the root turn's terminal) rather than OAR raw events.
 * Records emitted while the session opens are replayed to the first subscriber.
 */
class AcpOarSession implements OarRuntimeSession {
  private observer:
    | ((parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void)
    | undefined;
  private readonly early: { part: OarStreamRecordPart; terminal?: OarSessionTerminal }[] = [];
  private acp: AcpRuntimeSession | undefined;
  private turnInFlight = false;

  attach(acp: AcpRuntimeSession): void {
    this.acp = acp;
  }

  get id(): string {
    return this.requireSession().sessionId;
  }

  record(part: AcpStreamRecordPart): void {
    const terminal = terminalOf(part);
    if (this.observer === undefined) {
      this.early.push({ part, ...(terminal !== undefined ? { terminal } : {}) });
      return;
    }
    this.observer([part], terminal);
  }

  rawEvents(): () => void {
    // ACP does not produce OAR raw events; the worker loop uses `streamParts`.
    return () => {};
  }

  streamParts(
    observer: (parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void,
  ): () => void {
    this.observer = observer;
    for (const entry of this.early.splice(0)) observer([entry.part], entry.terminal);
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<OarControlOutcome> {
    const acp = this.requireSession();
    if (this.turnInFlight) {
      return { kind: 'rejected', code: 'busy', reason: new AcpTurnConflictError().message };
    }
    this.turnInFlight = true;
    // The turn outcome reaches the loop as the `turn_ended` record, not through this call.
    void acp.prompt(input).finally(() => {
      this.turnInFlight = false;
    });
    return ACCEPTED;
  }

  async deliver(input: string): Promise<OarDeliverResult> {
    const inputId = input.slice(0, 64);
    if (this.turnInFlight) {
      return {
        landed: 'rejected',
        inputId,
        code: 'busy',
        reason: 'the ACP agent cannot take input while its turn is running',
      };
    }
    const result = await this.prompt(input);
    return result.kind === 'accepted'
      ? { landed: 'prompted', inputId, result }
      : { landed: 'rejected', inputId, code: result.code, reason: result.reason };
  }

  async abort(): Promise<OarControlOutcome> {
    await this.requireSession().abort();
    return ACCEPTED;
  }

  async dispose(): Promise<void> {
    await this.acp?.dispose();
  }

  private requireSession(): AcpRuntimeSession {
    if (this.acp === undefined) throw new Error('the ACP session is not open yet');
    return this.acp;
  }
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
      const session = new AcpOarSession();
      const acp = await runtime.openSession({
        agentId,
        cwd: options.cwd,
        events: { onRecord: (part) => session.record(part) },
      });
      session.attach(acp);
      return session;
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
