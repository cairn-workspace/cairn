import { createHash } from 'node:crypto';
import {
  probeStdioMcpServer,
  type StdioMcpProbeResult,
  type StdioMcpServerSpec,
} from '@cairn/oar-runtime/stdio-mcp-proxy';
import type { MachineConnectorAvailabilityReport, MachineSyncDesiredMcp } from '@cairn/shared';

export const MCP_CHECK_CONCURRENCY = 3;
export const MCP_CHECK_TIMEOUT_MS = 60_000;
export const MCP_CHECK_RETRY_FAILED_MS = 10 * 60_000;

interface CheckState {
  readonly specHash: string;
  readonly checkedAt: number;
  readonly report: MachineConnectorAvailabilityReport;
  reported: boolean;
}

export interface StdioMcpChecker {
  update(desired: readonly MachineSyncDesiredMcp[]): void;
  unreported(): MachineConnectorAvailabilityReport[];
  markReported(reports: readonly MachineConnectorAvailabilityReport[]): void;
  idle(): Promise<void>;
}

export interface StdioMcpCheckerOptions {
  readonly probe?: (spec: StdioMcpServerSpec) => Promise<StdioMcpProbeResult>;
  readonly concurrency?: number;
  readonly retryFailedMs?: number;
  readonly now?: () => number;
  readonly onChecked?: () => void;
}

function specHashOf(spec: MachineSyncDesiredMcp): string {
  return createHash('sha256')
    .update(JSON.stringify([spec.slug, spec.command, spec.args, Object.entries(spec.env).sort()]))
    .digest('hex');
}

export function createStdioMcpChecker(options: StdioMcpCheckerOptions = {}): StdioMcpChecker {
  const probe =
    options.probe ??
    ((spec: StdioMcpServerSpec) => probeStdioMcpServer(spec, { timeoutMs: MCP_CHECK_TIMEOUT_MS }));
  const concurrency = options.concurrency ?? MCP_CHECK_CONCURRENCY;
  const retryFailedMs = options.retryFailedMs ?? MCP_CHECK_RETRY_FAILED_MS;
  const now = options.now ?? Date.now;
  const states = new Map<string, CheckState>();
  const queued = new Map<string, MachineSyncDesiredMcp>();
  const running = new Map<string, string>();
  let desiredIds = new Set<string>();
  let idleWaiters: Array<() => void> = [];

  const settleIdle = (): void => {
    if (queued.size > 0 || running.size > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const pump = (): void => {
    for (const [id, spec] of queued) {
      if (running.size >= concurrency) break;
      if (running.has(id)) continue;
      queued.delete(id);
      const specHash = specHashOf(spec);
      running.set(id, specHash);
      void probe({ slug: spec.slug, command: spec.command, args: spec.args, env: spec.env })
        .catch(
          (err: unknown): StdioMcpProbeResult => ({
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
          }),
        )
        .then((result) => {
          running.delete(id);
          if (!queued.has(id) && desiredIds.has(id)) {
            states.set(id, {
              specHash,
              checkedAt: now(),
              report: result.ok
                ? { connectorId: id, available: true, reason: null, tools: [...result.tools] }
                : { connectorId: id, available: false, reason: result.reason },
              reported: false,
            });
            options.onChecked?.();
          }
          pump();
          settleIdle();
        });
    }
  };

  return {
    update(desired) {
      desiredIds = new Set(desired.map((spec) => spec.id));
      for (const id of [...states.keys()]) if (!desiredIds.has(id)) states.delete(id);
      for (const id of [...queued.keys()]) if (!desiredIds.has(id)) queued.delete(id);
      for (const spec of desired) {
        const specHash = specHashOf(spec);
        if (running.get(spec.id) === specHash) {
          queued.delete(spec.id);
          continue;
        }
        const state = states.get(spec.id);
        const due =
          state === undefined ||
          state.specHash !== specHash ||
          (!state.report.available && now() - state.checkedAt >= retryFailedMs);
        if (due) queued.set(spec.id, spec);
      }
      pump();
      settleIdle();
    },
    unreported() {
      return [...states.values()].filter((state) => !state.reported).map((state) => state.report);
    },
    markReported(reports) {
      for (const report of reports) {
        const state = states.get(report.connectorId);
        if (state?.report === report) state.reported = true;
      }
    },
    idle() {
      if (queued.size === 0 && running.size === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}
