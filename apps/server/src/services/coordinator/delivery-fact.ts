import {
  type GitReceipt,
  resolveDefaultBranch,
  type TaskShip,
  taskBranchForSession,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';

export interface DeliveryFact {
  readonly landed: boolean;
  readonly noChange?: boolean;
  readonly text: string;
}

export interface DeliveryFactInput {
  readonly db: Db;
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly branch?: string | null;
  readonly ship: TaskShip | null | undefined;
  readonly receipt:
    | (Pick<GitReceipt, 'repo' | 'branch' | 'headSha' | 'ahead' | 'ship' | 'additionalReceipts'> &
        Partial<Pick<GitReceipt, 'files' | 'reason' | 'detail'>>)
    | null
    | undefined;
  readonly hasChanges: boolean;
  readonly unmergedAfterShip?: boolean;
}

function receiptIndicatesChanges(receipt: DeliveryFactInput['receipt']): boolean {
  if (receipt == null) return false;
  if (receipt.reason === 'no_changes' || receipt.reason === 'repo_missing') return false;
  if (Array.isArray(receipt.files)) {
    if (receipt.files.length > 0) return true;
    return (
      receipt.ahead > 0 &&
      (receipt.reason === 'commit_failed' ||
        receipt.detail?.includes('file list unavailable') === true ||
        receipt.detail?.includes('auto-commit failed') === true)
    );
  }
  return receipt.ahead > 0;
}

function shortSha(sha: string | null | undefined): string {
  return sha ? ` (${sha.slice(0, 12)})` : '';
}

export function baseBranchOf(db: Db, projectId: string | null): string {
  if (projectId === null) return resolveDefaultBranch(undefined);
  const row = db
    .select({ baseBranch: project.baseBranch })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  return resolveDefaultBranch(row?.baseBranch);
}

export function shipLandedOnBase(ship: TaskShip | null | undefined, base: string): boolean {
  return ship?.state === 'shipped' && ship.target === base;
}

export function deliveryFact(input: DeliveryFactInput): DeliveryFact {
  const base = baseBranchOf(input.db, input.projectId);
  const { ship, receipt } = input;
  const settled = ship ?? receipt?.ship ?? null;
  const workBranch =
    receipt?.branch ??
    input.branch ??
    (input.sessionId !== null ? taskBranchForSession(input.sessionId) : null);
  const workBranchText = workBranch !== null ? `work branch ${workBranch}` : 'the work branch';
  const unmergedTail = `the changes are on ${workBranchText}${shortSha(receipt?.headSha)}, not yet merged into ${base}`;
  const reason = settled?.reason !== undefined ? ` (${settled.reason})` : '';
  const pr = settled?.prUrl !== undefined ? ` ${settled.prUrl}` : '';

  if (receipt?.additionalReceipts !== undefined && receipt.additionalReceipts.length > 0) {
    const changedExtras = receipt.additionalReceipts.filter(
      (extra) => extra.ahead > 0 || extra.ship !== undefined,
    );
    if (changedExtras.length > 0) {
      const primaryLabel = receipt.repo ?? 'default';
      const primaryShip = settled;
      const primaryOk = primaryShip?.state === 'shipped' && shipLandedOnBase(primaryShip, base);
      const primaryStatus =
        primaryShip?.state === 'shipped'
          ? primaryOk
            ? `${primaryLabel}: merged${shortSha(primaryShip.headSha)}${primaryShip.prUrl ? ` ${primaryShip.prUrl}` : ''}`
            : `${primaryLabel}: not merged (pushed to ${primaryShip.target ?? workBranch ?? 'branch'}${primaryShip.prUrl ? ` ${primaryShip.prUrl}` : ''})`
          : primaryShip?.state === 'failed'
            ? `${primaryLabel}: merge failed${primaryShip.reason ? ` (${primaryShip.reason})` : ''}`
            : receipt.ahead > 0
              ? `${primaryLabel}: not merged (work branch ${receipt.branch}${shortSha(receipt.headSha)})`
              : `${primaryLabel}: no changes`;
      const extraStatuses = changedExtras.map((extra) => {
        const s = extra.ship;
        if (s?.state === 'shipped') {
          return `${extra.repo}: merged${shortSha(s.headSha)}${s.prUrl ? ` ${s.prUrl}` : ''}`;
        }
        if (s?.state === 'failed') {
          return `${extra.repo}: merge failed${s.reason ? ` (${s.reason})` : ''}`;
        }
        return `${extra.repo}: not merged (work branch ${extra.branch}${shortSha(extra.headSha)})`;
      });
      const allLanded =
        (receipt.ahead === 0 && primaryShip === null ? true : primaryOk) &&
        changedExtras.every((extra) => extra.ship?.state === 'shipped');
      return { landed: allLanded, text: [primaryStatus, ...extraStatuses].join('; ') };
    }
  }
  if (settled?.state === 'shipped') {
    const landed = shipLandedOnBase(settled, base);
    const shipText = landed
      ? `merged into ${base}${shortSha(settled.headSha)}${pr}`
      : settled.target === undefined
        ? `pushed${shortSha(settled.headSha)}${pr}; the record names no target branch, so whether it is merged is unknown`
        : `not merged into ${base}; the changes are only on branch ${settled.target}${shortSha(settled.headSha)}${pr}`;
    if (input.unmergedAfterShip === true) {
      return { landed: false, text: `${shipText}; newer changes came after that: ${unmergedTail}` };
    }
    return { landed, text: shipText };
  }
  if (settled?.state === 'shipping') {
    return { landed: false, text: `merging into ${settled.target ?? base}, not finished yet` };
  }
  if (settled?.state === 'queued') {
    return {
      landed: false,
      text: `queued to merge into ${settled.target ?? base}, not started yet`,
    };
  }
  if (settled?.state === 'failed') {
    const tail = input.hasChanges ? `; ${unmergedTail}` : '';
    return { landed: false, text: `merge failed${reason}${tail}` };
  }
  if (input.hasChanges || receiptIndicatesChanges(receipt)) {
    return { landed: false, text: unmergedTail };
  }
  return { landed: false, noChange: true, text: 'no code changes, no commit and no PR' };
}
