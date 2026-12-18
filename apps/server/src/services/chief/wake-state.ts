import type { GitReceipt } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import {
  baseBranchOf,
  type DeliveryFact,
  deliveryFact,
  shipLandedOnBase,
} from './delivery-fact.js';

type WakeStateKind = 'headline-chief' | 'headline-worker' | 'delivery' | 'closing';

export type WakeReceipt = Pick<GitReceipt, 'branch' | 'headSha' | 'ahead' | 'ship'>;

interface WakeStateData {
  readonly sessionId?: string;
  readonly receipt?: WakeReceipt;
}

const TOKEN_RE = /⟦wake:(headline-chief|headline-worker|delivery|closing):([^:⟧]+)(?::([^⟧]*))?⟧/g;

export function wakeStateToken(kind: WakeStateKind, todoId: string, data?: WakeStateData): string {
  const tail = data === undefined ? '' : `:${encodeURIComponent(JSON.stringify(data))}`;
  return `⟦wake:${kind}:${todoId}${tail}⟧`;
}

function dataOf(raw: string | undefined): WakeStateData {
  if (raw === undefined) return {};
  try {
    return JSON.parse(decodeURIComponent(raw)) as WakeStateData;
  } catch {
    return {};
  }
}

function headlineChief(phase: string): string {
  return phase === 'done' ? '已完成（done）' : `当前状态是 ${phase}，不是 done，不能说完成`;
}

function headlineWorker(phase: string): string {
  if (phase === 'done') return 'Worker 已结束，任务已标为 done。';
  if (phase === 'waiting_merge') {
    return 'Worker 已结束，有未合并改动，任务当前处于 waiting_merge（待合并）。';
  }
  if (phase === 'needs_input') {
    return 'Worker 本轮结束，但在等用户回答，任务当前处于 needs_input（待你回答）。';
  }
  return `Worker 已结束，任务当前状态是 ${phase}，不是 done，不能说完成。`;
}

function closingInstruction(phase: string, landed: boolean): string {
  if (phase === 'done' && landed) {
    return '本次合并/发货已成功完成：只用 1 句干脆简短的确认回复用户（例如：「已合并到 main（d11074f）。」或附上 PR 链接），严禁把功能改动摘要再重复写一遍。';
  }
  if (phase === 'waiting_merge') {
    return '请先替用户把关：若该任务理应有实测凭证或遗留临时测试文件（如 summary.json），请直接静默调用 steer_task 让该会话补验或清理，暂不向用户报完工；确认靠谱后，用 1–2 句简练人话向用户汇总改动内容与关键验证结果（第一句必须用上面这个 [标题](todo:<id>) 任务链接点名，不要只写纯文字标题，用户点击即可进入该 Worker 对话），并在结尾用一句自然的短问句主动询问用户接下来如何处理（例如：「需要我现在合并到 main、提个 PR，还是继续调整？」），不要声称已合并或已上线。';
  }
  if (phase === 'done') {
    return '请先替用户把关：若该任务理应有交付文件或实测凭证（如做幻灯片/表格/文档、改界面、跑代码），但 Worker 空口交差、预览明显有误或遗留临时测试文件（如 summary.json），请直接静默调用 steer_task 让该会话补验、修正或清理，暂不向用户报完工，也不要在用户聊天里暴露内部清理细节；确认靠谱后，在当前聊天框用 1–3 句精炼人话向用户汇总结果与关键取舍（第一句必须用上面这个 [标题](todo:<id>) 任务链接点名，不要只写纯文字标题，用户点击即可进入该 Worker 对话；交付状态不确定就说不确定，不要声称已合并或已上线）。';
  }
  if (phase === 'needs_input') {
    return '该 Worker 在等用户回答或拍板。不要替用户做决定、不要说任务已完成；用 1–2 句人话把它要用户确认的选项或问题原样说清（第一句必须用上面这个 [标题](todo:<id>) 任务链接点名），引导用户拍板或到任务里回答。';
  }
  return `该任务没有完成，当前状态是 ${phase}：照上面的交付事实告诉用户它停在哪、要不要他决定，不要说已完成、已合并或已上线。`;
}

function currentDelivery(
  db: Db,
  row: typeof todo.$inferSelect,
  data: WakeStateData,
): DeliveryFact & { suffix: string } {
  const sessionId = row.latestBuildId ?? data.sessionId ?? null;
  const ship =
    sessionId === null
      ? null
      : (db.select({ ship: session.ship }).from(session).where(eq(session.id, sessionId)).get()
          ?.ship ?? null);
  const fact = deliveryFact({
    db,
    projectId: row.projectId,
    sessionId,
    ship,
    receipt: data.receipt,
    hasChanges: row.hasChanges,
    unmergedAfterShip:
      row.phase === 'waiting_merge' && shipLandedOnBase(ship, baseBranchOf(db, row.projectId)),
  });
  const suffix = fact.noChange
    ? `（buildId=${sessionId ?? ''}；不要声称已修改代码、已提交或已合并）`
    : '';
  return { ...fact, suffix };
}

export function renderWakeState(db: Db, content: string): string {
  if (!content.includes('⟦wake:')) return content;
  return content.replace(TOKEN_RE, (_whole, kind: WakeStateKind, todoId: string, raw?: string) => {
    const row = db.select().from(todo).where(eq(todo.id, todoId)).get();
    if (row === undefined) return '（任务记录已不存在）';
    if (kind === 'headline-chief') return headlineChief(row.phase);
    if (kind === 'headline-worker') return headlineWorker(row.phase);
    const delivery = currentDelivery(db, row, dataOf(raw));
    if (kind === 'closing') return closingInstruction(row.phase, delivery.landed);
    return `${delivery.text}${delivery.suffix}`;
  });
}
