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
    | Pick<GitReceipt, 'repo' | 'branch' | 'headSha' | 'ahead' | 'ship' | 'additionalReceipts'>
    | null
    | undefined;
  readonly hasChanges: boolean;
  readonly unmergedAfterShip?: boolean;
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
  const workBranchText = workBranch !== null ? `工作分支 ${workBranch}` : '工作分支';
  const unmergedTail = `改动保存在${workBranchText}${shortSha(receipt?.headSha)}，尚未合并到 ${base}`;
  const reason = settled?.reason !== undefined ? `（${settled.reason}）` : '';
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
            ? `${primaryLabel}: 已合并${shortSha(primaryShip.headSha)}${primaryShip.prUrl ? ` ${primaryShip.prUrl}` : ''}`
            : `${primaryLabel}: 未合并（推送到 ${primaryShip.target ?? workBranch ?? 'branch'}${primaryShip.prUrl ? ` ${primaryShip.prUrl}` : ''}）`
          : primaryShip?.state === 'failed'
            ? `${primaryLabel}: 合并失败${primaryShip.reason ? `（${primaryShip.reason}）` : ''}`
            : receipt.ahead > 0
              ? `${primaryLabel}: 未合并（工作分支 ${receipt.branch}${shortSha(receipt.headSha)}）`
              : `${primaryLabel}: 无改动`;
      const extraStatuses = changedExtras.map((extra) => {
        const s = extra.ship;
        if (s?.state === 'shipped') {
          return `${extra.repo}: 已合并${shortSha(s.headSha)}${s.prUrl ? ` ${s.prUrl}` : ''}`;
        }
        if (s?.state === 'failed') {
          return `${extra.repo}: 合并失败${s.reason ? `（${s.reason}）` : ''}`;
        }
        return `${extra.repo}: 未合并（工作分支 ${extra.branch}${shortSha(extra.headSha)}）`;
      });
      const allLanded =
        (receipt.ahead === 0 && primaryShip === null ? true : primaryOk) &&
        changedExtras.every((extra) => extra.ship?.state === 'shipped');
      return { landed: allLanded, text: [primaryStatus, ...extraStatuses].join('；') };
    }
  }
  if (settled?.state === 'shipped') {
    const landed = shipLandedOnBase(settled, base);
    const shipText = landed
      ? `已合并到 ${base}${shortSha(settled.headSha)}${pr}`
      : settled.target === undefined
        ? `已推送${shortSha(settled.headSha)}${pr}，记录里没有目标分支，不能说已合并`
        : `未合并到 ${base}，改动只推送到分支 ${settled.target}${shortSha(settled.headSha)}${pr}`;
    if (input.unmergedAfterShip === true) {
      return { landed: false, text: `${shipText}；之后又有新改动：${unmergedTail}` };
    }
    return { landed, text: shipText };
  }
  if (settled?.state === 'shipping') {
    return { landed: false, text: `正在合并到 ${settled.target ?? base}，尚未完成` };
  }
  if (settled?.state === 'queued') {
    return { landed: false, text: `排队合并到 ${settled.target ?? base}，尚未开始` };
  }
  if (settled?.state === 'failed') {
    const tail = input.hasChanges ? `；${unmergedTail}` : '';
    return { landed: false, text: `合并失败${reason}${tail}` };
  }
  if (input.hasChanges || (receipt != null && receipt.ahead > 0)) {
    return { landed: false, text: unmergedTail };
  }
  return { landed: false, noChange: true, text: '无代码分支改动，未生成提交或 PR' };
}
