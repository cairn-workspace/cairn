import {
  type MachineHardware,
  type MachineStrainReason,
  type MachineWorkspaceDisk,
  machineStrain,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, project, session, team } from '../db/schema.js';
import { availableRuntimes } from '../services/tasks/dispatch-eligibility.js';
import { coordinatorMachineNames } from './machine-display.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { machineRunningCount } from './machines.js';

export interface MachineCachedProject {
  id: string;
  name: string;
  repoKind: string | null;
  source: 'local' | 'session';
}

export interface MachineHealthEntry {
  id: string;
  name: string;
  kind: string;
  online: boolean;
  acceptsAutoDispatch: boolean;
  isDefault: boolean;
  lastSeenAt: number | null;
  runningSteps: number;
  enabledRuntimes: string[];
  hardware: MachineHardware | null;
  workspaceDisk: MachineWorkspaceDisk | null;
  strain: MachineStrainReason[];
  cachedProjects: MachineCachedProject[];
  roleNote: string | null;
  tags: string[];
}

export interface ListMachinesHealthResult {
  machines: MachineHealthEntry[];
}

export function listMachinesHealth(
  db: Db,
  teamId: string,
  opts: {
    machineHub?: Pick<MachineWakeHub, 'isConnected'>;
    onlineOnly?: boolean;
    tag?: string;
    hideMemoryStrain?: boolean;
  } = {},
): ListMachinesHealthResult {
  const teamRow = db
    .select({ defaultMachineId: team.defaultMachineId })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  const defaultMachineId = teamRow?.defaultMachineId ?? null;

  const rows = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();

  const projectRows = db
    .select({
      id: project.id,
      name: project.name,
      repoKind: project.repoKind,
      localMachineId: project.localMachineId,
    })
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .all();
  const projectById = new Map(projectRows.map((p) => [p.id, p]));

  const sessionPairs = db
    .select({ machineId: session.machineId, projectId: session.projectId })
    .from(session)
    .where(
      and(eq(session.teamId, teamId), isNotNull(session.machineId), isNotNull(session.projectId)),
    )
    .all();

  const sessionProjectsByMachine = new Map<string, Set<string>>();
  for (const pair of sessionPairs) {
    if (pair.machineId === null || pair.projectId === null) continue;
    let set = sessionProjectsByMachine.get(pair.machineId);
    if (set === undefined) {
      set = new Set<string>();
      sessionProjectsByMachine.set(pair.machineId, set);
    }
    set.add(pair.projectId);
  }

  const names = coordinatorMachineNames(db, teamId);
  const tagFilter = opts.tag?.trim().toLowerCase();
  const machines: MachineHealthEntry[] = [];

  for (const row of rows) {
    const displayName = names.get(row.id);
    if (displayName === undefined) continue;
    const online =
      row.online && (opts.machineHub ? opts.machineHub.isConnected(row.id) || row.online : true);
    if (opts.onlineOnly === true && !online) continue;

    const tags = Array.isArray(row.tags) ? row.tags : [];
    if (tagFilter !== undefined && tagFilter !== '') {
      if (!tags.some((t) => t.toLowerCase() === tagFilter)) continue;
    }

    const capabilities = parseStoredCapabilities(row.capabilities);
    const hardware = capabilities?.hardware ?? null;
    const workspaceDisk = capabilities?.workspaceDisk ?? null;

    const cachedMap = new Map<string, MachineCachedProject>();
    for (const p of projectRows) {
      if (p.localMachineId === row.id) {
        cachedMap.set(p.id, { id: p.id, name: p.name, repoKind: p.repoKind, source: 'local' });
      }
    }
    for (const projectId of sessionProjectsByMachine.get(row.id) ?? []) {
      if (cachedMap.has(projectId)) continue;
      const p = projectById.get(projectId);
      if (p !== undefined) {
        cachedMap.set(p.id, { id: p.id, name: p.name, repoKind: p.repoKind, source: 'session' });
      }
    }
    const cachedProjects = [...cachedMap.values()].sort((a, b) => a.name.localeCompare(b.name));

    machines.push({
      id: row.id,
      name: displayName,
      kind: row.kind,
      online,
      acceptsAutoDispatch: row.acceptsAutoDispatch,
      isDefault: defaultMachineId === row.id,
      lastSeenAt: row.lastSeenAt ?? null,
      runningSteps: machineRunningCount(db, row.id),
      enabledRuntimes: availableRuntimes(row),
      hardware:
        opts.hideMemoryStrain === true && hardware !== null && hardware.memoryPressure !== undefined
          ? (({ memoryPressure: _omitted, ...rest }) => rest)(hardware)
          : hardware,
      workspaceDisk,
      strain:
        opts.hideMemoryStrain === true
          ? machineStrain(hardware).filter((reason) => reason !== 'memory')
          : machineStrain(hardware),
      cachedProjects,
      roleNote: row.roleNote ?? null,
      tags,
    });
  }

  machines.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { machines };
}

export function formatMachinesRoutingPromptSection(db: Db, teamId: string): string {
  const { machines } = listMachinesHealth(db, teamId);
  const annotated = machines.filter(
    (m) => (m.roleNote !== null && m.roleNote !== '') || m.tags.length > 0,
  );
  if (annotated.length === 0) return '';
  const lines = annotated.map((m) => {
    const status = !m.online
      ? 'offline'
      : m.acceptsAutoDispatch
        ? 'online'
        : 'online, auto-dispatch paused';
    const tagPart = m.tags.length > 0 ? ` [${m.tags.join(', ')}]` : '';
    const notePart = m.roleNote !== null && m.roleNote !== '' ? ` — ${m.roleNote}` : '';
    return `- \`${m.name}\` (${status})${tagPart}${notePart}`;
  });
  return [
    '## Execution Machines',
    'Structured runner roles and tags for routing decisions (call `list_machines` for live memory/disk/cached projects):',
    ...lines,
  ].join('\n');
}
