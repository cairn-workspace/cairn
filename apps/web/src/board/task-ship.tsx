import type {
  GitReceipt,
  ProjectRecord,
  StreamSummary,
  TaskMergeConflict,
  TaskShip,
} from '@cairn/shared';

export type TaskShipView =
  | {
      state: 'ready';
      receipt: GitReceipt;
      target: string | null;
      custom: boolean;
      conflictFiles?: readonly string[];
    }
  | { state: 'queued'; receipt: GitReceipt | null; target: string | null; ahead: number }
  | { state: 'shipping'; receipt: GitReceipt | null; target: string | null; custom: boolean }
  | { state: 'shipped'; target: string | null; headSha: string | null }
  | { state: 'pull-request'; prUrl: string; reason: string | null }
  | { state: 'failed'; target: string | null; reason: string | null; detail: string | null }
  | {
      state: 'stuck';
      receipt: GitReceipt | null;
      target: string | null;
      conflictFiles: readonly string[];
      reason: string;
    };

type ShipProject = Pick<ProjectRecord, 'repoKind' | 'baseBranch' | 'shipInstruction'>;

// What POST /ship accepts (apps/server task-ship.ts, its no-git-workspace and nothing-to-ship checks): the button is
// offered exactly when the server would take it.
function serverWouldShip(receipt: GitReceipt, ship: TaskShip | null | undefined): boolean {
  return (
    receipt.headSha !== null &&
    receipt.reason !== 'no_changes' &&
    receipt.reason !== 'repo_missing' &&
    !(receipt.ahead === 0 && receipt.ship === undefined) &&
    !(ship?.state === 'shipped' && ship.headSha === receipt.headSha && ship.prUrl === undefined)
  );
}

export function shipDetailLine(detail: string): string {
  const lines = detail
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const first = (lines[0] ?? '').replace(/[：:]$/, '');
  const last = lines.length > 1 ? (lines.at(-1) ?? '') : '';
  return last === '' ? first : `${first} · ${last}`;
}

function shipViewOf(ship: TaskShip): TaskShipView {
  if (ship.state === 'failed')
    return {
      state: 'failed',
      target: ship.target ?? null,
      reason: ship.reason ?? null,
      detail: ship.detail ?? null,
    };
  if (ship.prUrl !== undefined)
    return { state: 'pull-request', prUrl: ship.prUrl, reason: ship.reason ?? null };
  return { state: 'shipped', target: ship.target ?? null, headSha: ship.headSha ?? null };
}

export function taskShipView(input: {
  ship: TaskShip | null | undefined;
  project: ShipProject | undefined;
  latest: StreamSummary['gitReceipt'];
  conflict?: TaskMergeConflict | null | undefined;
}): TaskShipView | null {
  const { latest, project, ship, conflict } = input;
  if (project?.repoKind !== 'github' && project?.repoKind !== 'local') return null;
  if (conflict?.state === 'handing_back') return null;
  if (conflict?.state === 'stuck')
    return {
      state: 'stuck',
      receipt: latest?.receipt ?? null,
      target: project.baseBranch ?? null,
      conflictFiles: conflict.files,
      reason: conflict.reason,
    };
  const custom = (project.shipInstruction ?? '').trim() !== '';
  if (ship?.state === 'queued')
    return {
      state: 'queued',
      receipt: latest?.receipt ?? null,
      target: ship.target ?? null,
      ahead: ship.ahead ?? 0,
    };
  if (ship?.state === 'shipping')
    return {
      state: 'shipping',
      receipt: latest?.receipt ?? null,
      target: ship.target ?? null,
      custom,
    };
  // A later turn's receipt (one that is not the ship turn's own) with new commits is new work to merge.
  const fresh =
    latest !== null &&
    latest.receipt.ship === undefined &&
    (ship == null || latest.at > ship.at) &&
    serverWouldShip(latest.receipt, ship);
  if (fresh)
    return {
      state: 'ready',
      receipt: latest.receipt,
      target: project.baseBranch ?? null,
      custom,
      ...(conflict?.state === 'conflict' ? { conflictFiles: conflict.files } : {}),
    };
  return ship == null ? null : shipViewOf(ship);
}
