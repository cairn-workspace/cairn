import { randomUUID } from 'node:crypto';
import {
  type MachineCapabilities,
  type MachineTool,
  type MachineToolRefusalReason,
  type MachineToolResultBody,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  machineToolResultBodySchema,
  runnerOutOfWindow,
} from '@cairn/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine } from '../db/schema.js';
import { machineRowDisplayName } from './machine-display.js';
import type { MachineWakeHub } from './machine-wake-hub.js';

type MachineToolHub = Pick<
  MachineWakeHub,
  'connectionId' | 'isConnected' | 'onDisconnect' | 'sendToMachine'
>;

export interface MachineToolMount {
  readonly tool: MachineTool;
  readonly machines: Array<{
    readonly id: string;
    readonly name: string;
    readonly online: boolean;
    readonly ready: boolean;
    readonly unavailableReason?: string;
  }>;
}

export function coordinatorMachineToolName(tool: string): string {
  return `machine_${tool}`;
}

export class MachineToolRefusal extends Error {
  constructor(
    readonly reason: MachineToolRefusalReason,
    message: string,
    readonly machineId?: string,
  ) {
    super(`[${reason}] ${message}`);
    this.name = 'MachineToolRefusal';
  }
}

interface PendingMachineToolCall {
  readonly machineId: string;
  readonly connectionId: string;
  finish(
    outcome:
      | { ok: true; text: string }
      | { ok: false; reason: MachineToolRefusalReason; message: string },
  ): void;
}

const pendingByHub = new WeakMap<MachineToolHub, Map<string, PendingMachineToolCall>>();
const DEFAULT_MACHINE_TOOL_TIMEOUT_MS = 130_000;

function refusal(
  reason: MachineToolRefusalReason,
  message: string,
  machineId?: string,
): MachineToolRefusal {
  return new MachineToolRefusal(reason, message, machineId);
}

export function machineToolMounts(db: Pick<Db, 'select'>, teamId: string): MachineToolMount[] {
  const rows = db
    .select({
      id: machine.id,
      name: machine.name,
      online: machine.online,
      capabilities: machine.capabilities,
    })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();
  const byTool = new Map<string, { tool: MachineTool; machines: MachineToolMount['machines'] }>();
  for (const row of rows) {
    for (const tool of row.capabilities?.machineTools ?? []) {
      let mount = byTool.get(tool.name);
      if (mount === undefined) {
        mount = { tool, machines: [] };
        byTool.set(tool.name, mount);
      }
      mount.machines.push({
        id: row.id,
        name: machineRowDisplayName(row),
        online: row.online,
        ready: tool.ready,
        ...(tool.unavailableReason !== undefined
          ? { unavailableReason: tool.unavailableReason }
          : {}),
      });
    }
  }
  return [...byTool.values()].sort((a, b) => a.tool.name.localeCompare(b.tool.name));
}

export function resolveMachineToolMachine(
  db: Pick<Db, 'select'>,
  teamId: string,
  wanted: string,
):
  | {
      readonly id: string;
      readonly name: string;
      readonly online: boolean;
      readonly capabilities: MachineCapabilities | null;
    }
  | undefined {
  const rows = db
    .select({
      id: machine.id,
      name: machine.name,
      online: machine.online,
      capabilities: machine.capabilities,
    })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();
  return (
    rows.find((candidate) => candidate.id === wanted) ??
    rows.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase()) ??
    rows.find(
      (candidate) => machineRowDisplayName(candidate).toLowerCase() === wanted.toLowerCase(),
    )
  );
}

export function callMachineTool(
  deps: { db: Pick<Db, 'select'>; machineHub: MachineToolHub },
  input: {
    teamId: string;
    machine: string;
    tool: string;
    args: Record<string, unknown>;
    scopeKey: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<string> {
  const row = resolveMachineToolMachine(deps.db, input.teamId, input.machine);
  if (row === undefined) {
    return Promise.reject(refusal('unknown_machine', `unknown machine ${input.machine}`));
  }
  if (
    !row.online ||
    !deps.machineHub.isConnected(row.id) ||
    runnerOutOfWindow(row.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)
  ) {
    return Promise.reject(
      refusal(
        'machine_offline',
        `machine ${row.name} is offline or running an incompatible runner`,
        row.id,
      ),
    );
  }
  const tool = row.capabilities?.machineTools?.find((candidate) => candidate.name === input.tool);
  if (tool === undefined) {
    return Promise.reject(
      refusal('tool_not_listed', `machine ${row.name} does not list ${input.tool}`, row.id),
    );
  }
  if (!tool.ready) {
    return Promise.reject(
      refusal(
        'tool_not_ready',
        tool.unavailableReason ?? `machine ${row.name} reports ${input.tool} is not ready`,
        row.id,
      ),
    );
  }
  const connectionId = deps.machineHub.connectionId(row.id);
  if (connectionId === undefined) {
    return Promise.reject(refusal('machine_offline', `machine ${row.name} is offline`, row.id));
  }
  if (input.signal?.aborted === true) {
    return Promise.reject(
      refusal('timeout', 'the machine tool call was aborted before it started', row.id),
    );
  }

  let pending = pendingByHub.get(deps.machineHub);
  if (pending === undefined) {
    pending = new Map();
    pendingByHub.set(deps.machineHub, pending);
  }
  const active = pending;
  const requestId = randomUUID();
  return new Promise<string>((resolve, rejectPromise) => {
    const finish = (
      outcome:
        | { ok: true; text: string }
        | { ok: false; reason: MachineToolRefusalReason; message: string },
    ) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      input.signal?.removeEventListener('abort', abort);
      if (outcome.ok) resolve(outcome.text);
      else rejectPromise(refusal(outcome.reason, outcome.message, row.id));
    };
    const abort = () =>
      finish({ ok: false, reason: 'timeout', message: 'the machine tool call was aborted' });
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          reason: 'timeout',
          message: `machine ${row.name} did not answer ${input.tool} in time`,
        }),
      input.timeoutMs ?? DEFAULT_MACHINE_TOOL_TIMEOUT_MS,
    );
    const unsubscribe = deps.machineHub.onDisconnect((machineId) => {
      if (machineId === row.id) {
        finish({
          ok: false,
          reason: 'machine_offline',
          message: `machine ${row.name} disconnected`,
        });
      }
    });
    input.signal?.addEventListener('abort', abort, { once: true });
    active.set(requestId, {
      machineId: row.id,
      connectionId,
      finish: (outcome) => {
        if (outcome.ok) finish({ ok: true, text: outcome.text });
        else finish({ ok: false, reason: outcome.reason, message: outcome.message });
      },
    });
    if (
      !deps.machineHub.sendToMachine(row.id, {
        type: 'machine.tool',
        requestId,
        tool: input.tool,
        args: input.args,
        scopeKey: input.scopeKey,
      })
    ) {
      finish({ ok: false, reason: 'machine_offline', message: `machine ${row.name} is offline` });
    }
  });
}

export function acceptMachineToolResult(
  hub: MachineToolHub,
  machineId: string,
  requestId: string,
  body: MachineToolResultBody,
): boolean {
  const parsed = machineToolResultBodySchema.safeParse(body);
  if (!parsed.success) return false;
  const pending = pendingByHub.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== parsed.data.connectionId ||
    hub.connectionId(machineId) !== parsed.data.connectionId
  ) {
    return false;
  }
  pending.finish(parsed.data.result);
  return true;
}
