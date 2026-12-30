import type { TodoRecord } from '@cairn/shared';
import {
  fencedTitle,
  neutralizeIssueAttachmentTokens,
  quoteIssueLines,
  redactSecrets,
  titleAuthor,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, message, project, tokenUsage } from '../../db/schema.js';
import {
  formatSettleDeliveryLine,
  formatSettleExcerptBlock,
  formatSettleNoExcerptBlock,
  formatThirdPartyDeliveryBlock,
  formatThirdPartyTaskRef,
  formatWakeFactText,
  type WakeFactKind,
} from '../../prompts/coordinator-wakes.js';
import {
  evaluateWorkerArtifactCheck,
  formatWorkerArtifactCheckLines,
  listSessionDeliverables,
  requestTextOfTodo,
} from '../../runtime/oar/worker-artifact-check.js';
import { extractText, promptProjectName, taskLink } from './helpers.js';
import { OWNER_SHAPED_DELIVERABLE_RULE, wakeStateToken } from './wake-state.js';

const SETTLE_SUMMARY_MAX_CHARS = 600;

function formatWorkerWeightLine(db: Db, record: TodoRecord, buildId: string): string {
  const toolRow = db
    .select({ count: sql<number>`count(*)` })
    .from(message)
    .where(
      and(
        eq(message.conversationId, buildId),
        sql`json_valid(${message.content}) and json_extract(${message.content}, '$.kind') = 'toolcall'`,
      ),
    )
    .get();
  const usageRow = db
    .select({
      total: sql<number>`coalesce(sum(${tokenUsage.input} + ${tokenUsage.output} + ${tokenUsage.cacheRead} + ${tokenUsage.cacheWrite}), 0)`,
    })
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, buildId))
    .get();
  const toolCalls = Number(toolRow?.count ?? 0);
  const contextTokens = Number(usageRow?.total ?? 0);
  return `Worker weight: mode=${record.mode}, toolCalls=${toolCalls}, contextTokens=${contextTokens}.`;
}

function settleDeliveryBlock(db: Db, record: TodoRecord): string | null {
  const buildId = record.latestBuildId;
  if (buildId === null) return null;
  const buildRow = db.select().from(build).where(eq(build.id, buildId)).get();
  const projectRow =
    record.projectId === null
      ? undefined
      : db
          .select({ name: project.name })
          .from(project)
          .where(eq(project.id, record.projectId))
          .get();
  const deliveryState = wakeStateToken('delivery', record.id, { sessionId: buildId });
  const deliveryLine = formatSettleDeliveryLine({
    projectName: projectRow === undefined ? null : promptProjectName(projectRow.name),
    deliveryState,
    weightLine: formatWorkerWeightLine(db, record, buildId),
  });
  if (titleAuthor(record) === 'third-party') {
    return formatThirdPartyDeliveryBlock({ deliveryLine, buildId });
  }
  const rawExcerpt =
    db
      .select({ content: message.content })
      .from(message)
      .where(
        and(
          eq(message.conversationId, buildId),
          eq(message.role, 'assistant'),
          sql`(case when json_valid(${message.content}) then json_extract(${message.content}, '$.kind') end) is not 'modelCall'`,
        ),
      )
      .orderBy(desc(message.createdAt), sql`rowid desc`)
      .limit(10)
      .all()
      .map((row) => extractText(row.content)?.trim() ?? '')
      .find((text) => text !== '') ??
    (buildRow?.reportLine?.trim() || null);
  const deliverables = listSessionDeliverables(db, {
    teamId: record.teamId,
    sessionId: buildId,
    todoId: record.id,
  });
  if (rawExcerpt === null) {
    const checkLines = formatWorkerArtifactCheckLines(
      evaluateWorkerArtifactCheck({
        title: record.title,
        requestText: requestTextOfTodo(record),
        spec: record.spec,
        deliverables,
        hasChanges: record.hasChanges,
      }),
    );
    return formatSettleNoExcerptBlock({ deliveryLine, checkLines, buildId });
  }
  const checkLines = formatWorkerArtifactCheckLines(
    evaluateWorkerArtifactCheck({
      title: record.title,
      requestText: requestTextOfTodo(record),
      spec: record.spec,
      workerReply: rawExcerpt,
      deliverables,
      hasChanges: record.hasChanges,
    }),
  );
  const chars = Array.from(rawExcerpt);
  const clipped =
    chars.length > SETTLE_SUMMARY_MAX_CHARS
      ? `${chars.slice(0, SETTLE_SUMMARY_MAX_CHARS).join('')}（已截断）`
      : chars.join('');
  const quotedExcerpt = quoteIssueLines(
    neutralizeIssueAttachmentTokens(redactSecrets(clipped).value as string),
  );
  return formatSettleExcerptBlock({ deliveryLine, checkLines, buildId, quotedExcerpt });
}

export function settleWakePrompt(db: Db, record: TodoRecord): string {
  const extra = settleDeliveryBlock(db, record);
  if (extra === null) return wakeFacts('settle', record, null);
  if (titleAuthor(record) !== 'third-party') {
    return `${wakeFacts('settle', record, null)}\n${extra}`;
  }
  const ref = formatThirdPartyTaskRef(taskLink(record.id, '任务'));
  return `${wakeFactText('settle', record, ref, null)}\n${extra}\n${fencedTitle(record.title, record)}`;
}

export function wakeFacts(
  kind: WakeFactKind,
  todoRecord: TodoRecord,
  errorMessage: string | null,
): string {
  if (titleAuthor(todoRecord) !== 'third-party') {
    return wakeFactText(kind, todoRecord, taskLink(todoRecord.id, todoRecord.title), errorMessage);
  }
  const ref = formatThirdPartyTaskRef(taskLink(todoRecord.id, '任务'));
  const facts = wakeFactText(kind, todoRecord, ref, errorMessage);
  return `${facts}\n${fencedTitle(todoRecord.title, todoRecord)}`;
}

function wakeFactText(
  kind: WakeFactKind,
  todoRecord: TodoRecord,
  ref: string,
  errorMessage: string | null,
): string {
  return formatWakeFactText({
    kind,
    ref,
    todoId: todoRecord.id,
    headlineToken: wakeStateToken('headline-chief', todoRecord.id),
    ownerShapedDeliverableRule: OWNER_SHAPED_DELIVERABLE_RULE,
    errorMessage,
  });
}
