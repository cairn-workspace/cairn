import type { GitReceipt, TaskShip } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';

export interface DeliveryFact {
  readonly landed: boolean;
  readonly text: string;
}

export interface DeliveryFactInput {
  readonly db: Db;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly ship: TaskShip | null | undefined;
  readonly receipt: GitReceipt | null | undefined;
  readonly hasChanges: boolean;
  readonly unmergedAfterShip?: boolean;
}

function shortSha(sha: string | null | undefined): string {
  return sha ? ` (${sha.slice(0, 12)})` : '';
}

function baseBranchOf(db: Db, projectId: string): string {
  const row = db
    .select({ baseBranch: project.baseBranch })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  return row?.baseBranch?.trim() || 'main';
}

/** The one place that turns ship record + worker git receipt into the delivery sentence handed to the Coordinator. */
export function deliveryFact(input: DeliveryFactInput): DeliveryFact {
  const base = baseBranchOf(input.db, input.projectId);
  const { ship, receipt } = input;
  const settled = ship ?? receipt?.ship ?? null;
  const workBranch =
    receipt?.branch ?? (input.sessionId !== null ? `cairn/task-${input.sessionId}` : null);
  const workBranchText = workBranch !== null ? `工作分支 ${workBranch}` : '工作分支';
  const unmergedTail = `改动保存在${workBranchText}${shortSha(receipt?.headSha)}，尚未合并到 ${base}`;
  const reason = settled?.reason !== undefined ? `（${settled.reason}）` : '';
  const pr = settled?.prUrl !== undefined ? ` ${settled.prUrl}` : '';

  if (settled?.state === 'shipped') {
    const landed = settled.target === base;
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
  if (settled?.state === 'failed') {
    const tail = input.hasChanges ? `；${unmergedTail}` : '';
    return { landed: false, text: `合并失败${reason}${tail}` };
  }
  if (input.hasChanges || (receipt != null && receipt.ahead > 0)) {
    return { landed: false, text: unmergedTail };
  }
  return { landed: false, text: '无代码分支改动，未生成提交或 PR' };
}
