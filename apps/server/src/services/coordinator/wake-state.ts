import type { GitReceipt } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import {
  evaluateWorkerArtifactCheck,
  listSessionDeliverables,
  requestTextOfTodo,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../oar/worker-artifact-check.js';
import {
  baseBranchOf,
  type DeliveryFact,
  deliveryFact,
  shipLandedOnBase,
} from './delivery-fact.js';
import { enrichFlushedWakePrompt } from './holding-updates.js';
import { recordedMergeRequest } from './owner-messages.js';

const MERGE_REQUEST_EXCERPT = 200;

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

export const OWNER_SHAPED_DELIVERABLE_RULE =
  '例外，优先于本条其余所有写法要求：若用户在原话或任务说明里规定了交付物的确切格式（首行、末行、条数、逐条写法），你这一轮的回复就只是交付物本身——照抄 Worker 结项摘录里符合该格式的内容，回复的第一个字符就是他规定的第一行；前后不加任务链接、前言（如「已完成，早报如下」）、收尾或问句（任务卡片系统已另行发给他）。';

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

function closingInstruction(
  phase: string,
  landed: boolean,
  artifactWarn: boolean,
  sessionId: string,
  mergeRequest: string | null,
): string {
  const warnPrefix = artifactWarn
    ? `The ${WORKER_ARTIFACT_CHECK_HEADER} above found a wrong or mismatched file. Do not report this as a normal finish. If the wrong file is already shown in the conversation, first tell the user in plain words and in the user's language: what was attached, how it differs from what the task asked for, and whether the right file has been sent or has to be made again. Never show the check's label or internal IDs. Use steer_task if the right file is still missing. `
    : '';
  if (phase === 'done' && landed) {
    if (artifactWarn) {
      return `${warnPrefix}本次合并/发货已成功完成，说明完产物问题后用 1 句简短确认合并结果（例如：「已合并到 main（d11074f）。」或附上 PR 链接）。`;
    }
    return '本次合并/发货已成功完成：只用 1 句干脆简短的确认回复用户（例如：「已合并到 main（d11074f）。」或附上 PR 链接；Worker 报了 CI 或上线检查的结果就一并说出来，没通过或没查到也照实说），严禁把功能改动摘要再重复写一遍。';
  }
  if (phase === 'waiting_merge') {
    const report = `${warnPrefix}请先替用户把关（核对上方 ${WORKER_ARTIFACT_CHECK_HEADER} 的结果、产物类型是否匹配任务性质、实测凭证与工作区）：若产物类型不符/Worker 承认误附且已展示在对话里，必须用自然人话提醒用户并视需要 steer_task 补交；若只是缺实测凭证或遗留临时测试文件（如 summary.json），直接静默调用 steer_task 让该会话补验或清理，暂不向用户报完工；确认靠谱后，用 1–2 句简练人话向用户汇总改动内容与关键验证结果（有 Worker 附上的报告就请用户看报告；几行的小改动没有报告是正常的，不要为此让 Worker 补；涉及数据迁移、登录权限或删除数据的改动要点明风险；第一句必须用上面这个 [标题](todo:<id>) 任务链接点名，不要只写纯文字标题，用户点击即可进入该 Worker 对话），`;
    if (mergeRequest !== null) {
      return `${report}并调用 ship_task（sessionId=${sessionId}）直接合并：用户已经要求过（原话：${JSON.stringify(mergeRequest.slice(0, MERGE_REQUEST_EXCERPT))}），不要再用 ask_user 问一遍，也不要声称已合并或已上线。只有把关时发现问题，或用户后来改口说先不合并，才不要调用 ship_task，把情况告诉用户。`;
    }
    return `${report}随后必须调用 ask_user 问要不要合并：传 mergeSessionId=${sessionId}，只写一个问题（简明纯文本、严禁内嵌图片/HTML/attachment: 标记），options 传空数组。选项、目标分支和版本由 Cairn 写进卡片；用户点了合并，Cairn 会直接开始合并，不用你再调用 ship_task，不要用纯文本尾部问句代替 ask_user，也不要声称已合并或已上线。`;
  }
  if (phase === 'done') {
    return `${warnPrefix}${OWNER_SHAPED_DELIVERABLE_RULE}请先替用户把关（核对上方 ${WORKER_ARTIFACT_CHECK_HEADER} 的结果、产物类型是否匹配任务性质、实测凭证与工作区）：若产物类型不符/Worker 承认误附且已展示在对话里，必须用自然人话提醒用户并视需要 steer_task 补交；若该任务理应有交付文件或实测凭证（如做幻灯片/表格/文档、改界面、跑代码），但 Worker 空口交差、预览明显有误或遗留临时测试文件（如 summary.json），请直接静默调用 steer_task 让该会话补验、修正或清理，暂不向用户报完工，也不要在用户聊天里暴露内部清理细节；确认靠谱后，在当前聊天框用 1–3 句精炼人话向用户汇总结果与关键取舍（第一句必须用上面这个 [标题](todo:<id>) 任务链接点名，不要只写纯文字标题，用户点击即可进入该 Worker 对话；交付状态不确定就说不确定，不要声称已合并或已上线）。`;
  }
  if (phase === 'needs_input') {
    return `${warnPrefix}该 Worker 在等用户回答或拍板。不要替用户做决定、不要说任务已完成；用 1–2 句人话把它要用户确认的选项或问题原样说清（第一句必须用上面这个 [标题](todo:<id>) 任务链接点名），引导用户拍板或到任务里回答。`;
  }
  return `${warnPrefix}该任务没有完成，当前状态是 ${phase}：照上面的交付事实告诉用户它停在哪、要不要他决定，不要说已完成、已合并或已上线。`;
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

export function renderWakeState(
  db: Db,
  content: string,
  meta?: { readonly threadId: string; readonly stepId: string },
): string {
  const rendered = !content.includes('⟦wake:')
    ? content
    : content.replace(TOKEN_RE, (_whole, kind: WakeStateKind, todoId: string, raw?: string) => {
        const row = db.select().from(todo).where(eq(todo.id, todoId)).get();
        if (row === undefined) return '（任务记录已不存在）';
        if (kind === 'headline-chief') return headlineChief(row.phase);
        if (kind === 'headline-worker') return headlineWorker(row.phase);
        const data = dataOf(raw);
        const delivery = currentDelivery(db, row, data);
        if (kind === 'closing') {
          const sessionId = row.latestBuildId ?? data.sessionId ?? null;
          const deliverables = listSessionDeliverables(db, {
            teamId: row.teamId,
            sessionId,
            todoId: row.id,
          });
          const artifactWarn =
            deliverables.length > 0 &&
            evaluateWorkerArtifactCheck({
              title: row.title,
              requestText: requestTextOfTodo(row),
              spec: row.spec,
              deliverables,
              hasChanges: row.hasChanges,
            }).status === 'warn';
          const mergeRequest = recordedMergeRequest(db, meta?.threadId, row.mergeRequestMessageId);
          return closingInstruction(
            row.phase,
            delivery.landed,
            artifactWarn,
            sessionId ?? '',
            mergeRequest?.text ?? null,
          );
        }
        return `${delivery.text}${delivery.suffix}`;
      });
  return meta === undefined
    ? rendered
    : enrichFlushedWakePrompt(db, meta.threadId, meta.stepId, rendered);
}
