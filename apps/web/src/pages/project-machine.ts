import type { MachineRecord, ProjectRecord } from '@cairn/shared';

// s121 (BACKEND-LEAD.md `s121-local-project-machine`): a local project records the runner its folder is on, as
// `localMachineId` on the project record and in the create body (the row names `POST /api/teams/:id/projects`; the
// route is `POST /api/projects`). The shared project schema gains the field with that row; until then this is the
// shape the web sends and reads.
export interface LocalProjectMachine {
  localMachineId?: string | null;
}

// The server checks a local path on its own disk (`validateLocalRepoPath`), and its folder picker and directory
// browser list that disk, so the folder defaults to the runner that shares the server's computer (`local`). When a
// host has no server-host runner and only one remote runner, pick that runner; when multiple remote runners exist,
// require an explicit choice in the picker (s160 #3).
export function serverHostRunnerId(
  machines: readonly Pick<MachineRecord, 'id' | 'kind'>[] | undefined,
): string | null {
  return machines?.find((machine) => machine.kind === 'local')?.id ?? null;
}

export function defaultLocalProjectMachineId(
  machines: readonly Pick<MachineRecord, 'id' | 'kind'>[] | undefined,
): string | null {
  const hostId = serverHostRunnerId(machines);
  if (hostId !== null) return hostId;
  if (machines?.length === 1) return machines[0]?.id ?? null;
  return null;
}

export function localProjectMachineId(project: ProjectRecord | undefined): string | null {
  if (project?.repoKind !== 'local') return null;
  const id = (project as ProjectRecord & LocalProjectMachine).localMachineId;
  return typeof id === 'string' && id !== '' ? id : null;
}
