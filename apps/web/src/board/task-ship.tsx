import {
  type GitReceipt,
  gitReceiptOfStreamPayload,
  type ProjectRecord,
  type StreamRecord,
  type TaskShip,
} from '@cairn/shared';

export type TaskShipView =
  | { state: 'ready'; receipt: GitReceipt; target: string | null; custom: boolean }
  | { state: 'shipping'; receipt: GitReceipt | null; target: string | null; custom: boolean }
  | { state: 'shipped'; target: string | null; headSha: string | null }
  | { state: 'pull-request'; prUrl: string; reason: string | null }
  | { state: 'failed'; target: string | null; reason: string | null };

type ShipProject = Pick<ProjectRecord, 'repoKind' | 'baseBranch' | 'shipInstruction'>;

function latestReceipt(
  records: readonly Pick<StreamRecord, 'kind' | 'payload' | 'at'>[],
): { receipt: GitReceipt; at: number } | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind !== 'tool') continue;
    const receipt = gitReceiptOfStreamPayload(record.payload);
    if (receipt !== null) return { receipt, at: record.at };
  }
  return null;
}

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

function shipViewOf(ship: TaskShip): TaskShipView {
  if (ship.state === 'failed')
    return { state: 'failed', target: ship.target ?? null, reason: ship.reason ?? null };
  if (ship.prUrl !== undefined)
    return { state: 'pull-request', prUrl: ship.prUrl, reason: ship.reason ?? null };
  return { state: 'shipped', target: ship.target ?? null, headSha: ship.headSha ?? null };
}

export function taskShipView(input: {
  ship: TaskShip | null | undefined;
  project: ShipProject | undefined;
  records: readonly Pick<StreamRecord, 'kind' | 'payload' | 'at'>[];
}): TaskShipView | null {
  const { project, ship } = input;
  if (project?.repoKind !== 'github' && project?.repoKind !== 'local') return null;
  const custom = (project.shipInstruction ?? '').trim() !== '';
  const latest = latestReceipt(input.records);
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
    return { state: 'ready', receipt: latest.receipt, target: project.baseBranch ?? null, custom };
  return ship == null ? null : shipViewOf(ship);
}
