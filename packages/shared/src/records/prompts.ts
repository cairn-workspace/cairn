import {
  buildPlanFirstRoundInstruction,
  CAIRN_PUSHES_NOTE,
  CONFIRMED_PLAN_NOTE_HEAD,
  CONFIRMED_PLAN_NOTE_TAIL,
  DECISIONS_BLOCK_CLOSE,
  DECISIONS_BLOCK_OPEN,
  DRAFT_WORK_BRANCH_NOTE_TAIL,
  HISTORY_FENCE_NOTE,
  HOSTED_WORK_BRANCH_NOTE_TAIL,
  ISSUE_TEXT_OMITTED,
  LEGACY_WORK_BRANCH_NOTE_HEAD,
  LEGACY_WORK_BRANCH_NOTE_TAIL,
  MACHINE_TOOL_FENCE_NOTE,
  MAIL_FENCE_NOTE,
  NEUTRAL_WORK_BRANCH_NOTE_TAIL,
  PLAN_NOTE_HEAD,
  PLAN_NOTE_TAIL,
  PRE_REVIEW_WORK_BRANCH_NOTE_TAIL,
  PREVIOUS_WORK_BRANCH_NOTE_TAIL,
  REPLAN_PROMPT_SHAPE,
  REPORT_FENCE_NOTE,
  RESTART_PROMPT_SHAPE,
  RETRY_LESSON_TRUNCATED,
  RETRY_LESSONS_SHAPE,
  REVIEW_REJECT_PROMPT_SHAPE,
  WORK_BRANCH_NOTE_HEAD,
  WORK_BRANCH_NOTE_TAIL,
} from '../prompts/task.js';
import { MAIL_WAKE_PROVENANCE_RE } from '../protocol/prompt-protocol-markers.js';
import { findHistoryMarker } from './history-marker.js';
import {
  fenceIssueText,
  ISSUE_FENCE_CLOSE,
  ISSUE_FENCE_OPEN,
  ISSUE_FENCE_QUOTE,
  LINE_BREAKS,
  neutralizeIssueAttachmentTokens,
  quoteIssueLines,
} from './issue-fence.js';
import { TRANSCRIPT_PROMPT_ROW_ID_PREFIX } from './prompt-markers.js';

export { fenceIssueText, ISSUE_FENCE_OPEN, neutralizeIssueAttachmentTokens, quoteIssueLines };

import {
  renderTaskText,
  type TaskDecision,
  type TaskRequest,
  type TaskTitleAuthor,
} from './task-request.js';

export interface TaskSource {
  sourceKind?: string | null;
  sourceRef?: string | null;
  request?: TaskRequest | null;
}

export function isIssueSourcedTask(source: TaskSource | undefined): boolean {
  return source?.sourceKind === 'github-issue';
}

export const MAIL_FENCE_OPEN = '【邮件原文';
export const MAIL_EVENT_LINE_PREFIX = '邮件事件 ';
const MAIL_FENCE_CLOSE = `${MAIL_FENCE_OPEN}结束`;

export function fenceMailText(label: string, text: string): string {
  const safe = label.replace(/[^\p{L}\p{N}._@+:-]/gu, '') || 'unknown';
  return `${MAIL_FENCE_OPEN} · ${safe}】${MAIL_FENCE_NOTE}\n${quoteIssueLines(neutralizeIssueAttachmentTokens(text))}\n${MAIL_FENCE_CLOSE} · ${safe}】`;
}

export const REPORT_FENCE_OPEN = '【调研报告原文';
const REPORT_FENCE_CLOSE = `${REPORT_FENCE_OPEN}结束`;

export function fenceReportText(label: string, text: string): string {
  const safe = label.replace(/[^\p{L}\p{N}._#-]/gu, '') || 'unknown';
  return `${REPORT_FENCE_OPEN} · ${safe}】${REPORT_FENCE_NOTE}\n${quoteIssueLines(neutralizeIssueAttachmentTokens(text))}\n${REPORT_FENCE_CLOSE} · ${safe}】`;
}

export const MACHINE_TOOL_FENCE_OPEN = '【电脑与页面内容原文';
const MACHINE_TOOL_FENCE_CLOSE = `${MACHINE_TOOL_FENCE_OPEN}结束`;

export function fenceMachineToolText(tool: string, text: string): string {
  const safe = tool.replace(/[^\p{L}\p{N}._-]/gu, '') || 'unknown';
  return `${MACHINE_TOOL_FENCE_OPEN} · ${safe}】${MACHINE_TOOL_FENCE_NOTE}\n${quoteIssueLines(neutralizeIssueAttachmentTokens(text))}\n${MACHINE_TOOL_FENCE_CLOSE} · ${safe}】`;
}

export const HISTORY_FENCE_OPEN = '【此前的对话';
const HISTORY_FENCE_CLOSE = `${HISTORY_FENCE_OPEN}结束`;

export function fenceHistoryText(text: string): string {
  return `${HISTORY_FENCE_OPEN}】${HISTORY_FENCE_NOTE}\n${quoteIssueLines(neutralizeIssueAttachmentTokens(text))}\n${HISTORY_FENCE_CLOSE}】`;
}

export function isMailWakeText(text: string): boolean {
  return MAIL_WAKE_PROVENANCE_RE.test(text);
}

function mailFenceSpan(text: string, open: number): { end: number } | null {
  let offset = open;
  const lines = text.slice(open).split('\n');
  for (let i = 1; i < lines.length; i++) {
    offset += (lines[i - 1]?.length ?? 0) + 1;
    const line = lines[i] ?? '';
    if (!line.startsWith(MAIL_FENCE_CLOSE)) continue;
    const endMark = line.indexOf('】');
    if (endMark < 0) return null;
    return { end: offset + endMark + 1 };
  }
  return null;
}

export function dropMailFence(text: string): string {
  let out = text;
  for (;;) {
    const open = out.indexOf(MAIL_FENCE_OPEN);
    if (open < 0) return out;
    const span = mailFenceSpan(out, open);
    if (span === null) return out;
    out = `${out.slice(0, open)}${out.slice(span.end)}`.replace(/\n{3,}/g, '\n\n');
  }
}

export function mailFenceBlock(text: string): string | null {
  const open = text.indexOf(MAIL_FENCE_OPEN);
  if (open < 0) return null;
  const span = mailFenceSpan(text, open);
  return span === null ? null : text.slice(open, span.end);
}

export function mailSharedTranscript(text: string): string {
  if (!isMailWakeText(text)) return dropMailFence(text);
  const marker = findHistoryMarker(text);
  const body = marker === null ? text : text.slice(0, marker.index);
  const lines = body.split('\n');
  const ids = lines.find((line) => line.startsWith(MAIL_EVENT_LINE_PREFIX)) ?? '';
  const head = [lines[0] ?? '', ids].filter((line) => line !== '').join('\n');
  return dropMailFence(marker === null ? head : `${head}\n\n${marker.line}`);
}

export function thirdPartyFenceAt(text: string): { at: number; open: string } | null {
  const hits = [ISSUE_FENCE_OPEN, MAIL_FENCE_OPEN]
    .map((open) => ({ at: text.indexOf(open), open }))
    .filter((hit) => hit.at >= 0);
  if (hits.length === 0) return null;
  return hits.reduce((best, hit) => (hit.at < best.at ? hit : best));
}

export function issueFenceQuotedLines(lines: readonly string[]): (string | null)[] {
  let inFence = false;
  return lines.map((line) => {
    if (line.startsWith(ISSUE_FENCE_OPEN)) {
      inFence = !line.startsWith(ISSUE_FENCE_CLOSE);
      return null;
    }
    return inFence && line.startsWith(ISSUE_FENCE_QUOTE)
      ? line.slice(ISSUE_FENCE_QUOTE.length)
      : null;
  });
}

export function titleAuthor(source: TaskSource | undefined): TaskTitleAuthor {
  const request = source?.request;
  if (request != null) {
    return request.titleSource;
  }
  return isIssueSourcedTask(source) ? 'third-party' : 'owner';
}

export function fencedTitle(title: string, source: TaskSource | undefined): string {
  const author = titleAuthor(source);
  if (author === 'third-party') {
    const ref = source?.request != null ? source.request.titleSourceRef : source?.sourceRef;
    return fenceIssueText(ref, title);
  }
  if (author === 'coordinator') return `named by the Coordinator: ${title}`;
  if (author === 'worker') return `named by the worker: ${title}`;
  return title;
}

export function buildTaskPromptText(title: string, spec: string, source?: TaskSource): string {
  if (source?.request != null) {
    return `${fencedTitle(title, source)}\n\n${renderTaskText(source.request)}`;
  }
  if (!isIssueSourcedTask(source)) return `${title}\n\n${spec}`;
  return fenceIssueText(source?.sourceRef, `${title}\n\n${spec}`);
}

export function appendDecisionsNote(
  prompt: string,
  decisions: readonly TaskDecision[] | undefined,
): string {
  if (decisions === undefined || decisions.length === 0) return prompt;
  const lines = decisions.map(
    (d) => `- Question (${d.requestId}): ${d.question}\n  Decision: ${d.answer}`,
  );
  const block = [DECISIONS_BLOCK_OPEN, ...lines, DECISIONS_BLOCK_CLOSE].join('\n');
  return prompt === '' ? block : `${prompt}\n\n${block}`;
}

export * from './prompt-markers.js';

export function transcriptPromptRowId(stepId: string): string {
  return `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}${stepId}`;
}

export function buildReplanPrompt(feedback: string): string {
  return `${REPLAN_PROMPT_SHAPE.head}${feedback}${REPLAN_PROMPT_SHAPE.tail}`;
}

export function buildReviewRejectPrompt(feedback: string): string {
  return `${REVIEW_REJECT_PROMPT_SHAPE.head}${feedback}${REVIEW_REJECT_PROMPT_SHAPE.tail}`;
}

export const RESTART_FEEDBACK_MAX_CHARS = 4_000;

export function buildRestartPrompt(feedback: string): string {
  let embedded = feedback;
  if (feedback.length > RESTART_FEEDBACK_MAX_CHARS) {
    embedded = feedback.slice(0, RESTART_FEEDBACK_MAX_CHARS);
    if (/[\uD800-\uDBFF]$/.test(embedded)) embedded = embedded.slice(0, -1);
    embedded = `${embedded}……（反馈过长，已截断）`;
  }
  return `${RESTART_PROMPT_SHAPE.head}${embedded}${RESTART_PROMPT_SHAPE.tail}`;
}

export const RETRY_LESSONS_MAX_CHARS = 3_000;

export function buildRetryLessonsSection(lessonsNewestFirst: readonly string[]): string | null {
  const lessons = lessonsNewestFirst
    .map((lesson) => {
      const lines = lesson.replace(LINE_BREAKS, '\n').split('\n');
      const quoted = issueFenceQuotedLines(lines);
      return lines
        .flatMap((line, i) => {
          if (!line.startsWith(ISSUE_FENCE_OPEN)) return quoted[i] === null ? [line] : [];
          return line.startsWith(ISSUE_FENCE_CLOSE) ? [] : [ISSUE_TEXT_OMITTED];
        })
        .join('\n')
        .trim();
    })
    .filter((lesson) => lesson !== '');
  if (lessons.length === 0) return null;
  let budget =
    RETRY_LESSONS_MAX_CHARS - RETRY_LESSONS_SHAPE.head.length - RETRY_LESSONS_SHAPE.tail.length - 2;
  const items: string[] = [];
  for (const lesson of lessons) {
    const item = `- ${lesson}`;
    const cost = item.length + 1;
    if (cost <= budget) {
      items.push(item);
      budget -= cost;
      continue;
    }
    let cut = item.slice(0, Math.max(0, budget - 1 - RETRY_LESSON_TRUNCATED.length));
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    if (cut.length > 2) items.push(`${cut}${RETRY_LESSON_TRUNCATED}`);
    break;
  }
  return `${RETRY_LESSONS_SHAPE.head}\n${items.join('\n')}\n${RETRY_LESSONS_SHAPE.tail}`;
}

export function withRetryLessons(
  instruction: string | undefined,
  kind: 'plan' | 'build',
  lessons: string | null,
): string | undefined {
  if (lessons === null) return instruction;
  const base = instruction ?? (kind === 'plan' ? buildPlanFirstRoundInstruction() : undefined);
  return base === undefined ? lessons : `${base}\n\n${lessons}`;
}

export function composeTaskPromptWithInstruction(taskText: string, instruction: string): string {
  return `${taskText}\n\n${instruction}`;
}

export function buildPlanLocationNote(planFile: string): string {
  return `${PLAN_NOTE_HEAD}${planFile}${PLAN_NOTE_TAIL}`;
}

export function appendPlanLocationNote(prompt: string, planFile: string): string {
  return prompt.includes(PLAN_NOTE_HEAD) ? prompt : `${prompt}\n${buildPlanLocationNote(planFile)}`;
}

const WORK_BRANCH_NOTE_SHAPES: readonly { head: string; tails: readonly string[] }[] = [
  {
    head: WORK_BRANCH_NOTE_HEAD,
    tails: [
      NEUTRAL_WORK_BRANCH_NOTE_TAIL,
      HOSTED_WORK_BRANCH_NOTE_TAIL,
      WORK_BRANCH_NOTE_TAIL,
      PREVIOUS_WORK_BRANCH_NOTE_TAIL,
    ],
  },
  {
    head: LEGACY_WORK_BRANCH_NOTE_HEAD,
    tails: [
      DRAFT_WORK_BRANCH_NOTE_TAIL,
      PRE_REVIEW_WORK_BRANCH_NOTE_TAIL,
      LEGACY_WORK_BRANCH_NOTE_TAIL,
    ],
  },
];

export function buildWorkBranchNote(
  branch: string,
  baseBranch?: string | null,
  cairnPushes = false,
): string {
  const base = baseBranch == null ? '' : `\nTarget base branch: ${baseBranch}.`;
  if (cairnPushes) {
    return `${WORK_BRANCH_NOTE_HEAD}${branch}${base}${CAIRN_PUSHES_NOTE}${HOSTED_WORK_BRANCH_NOTE_TAIL}`;
  }
  return `${WORK_BRANCH_NOTE_HEAD}${branch}${base}${NEUTRAL_WORK_BRANCH_NOTE_TAIL}`;
}

export function appendWorkBranchNote(
  prompt: string,
  branch: string,
  baseBranch?: string | null,
  cairnPushes = false,
): string {
  const note = buildWorkBranchNote(branch, baseBranch, cairnPushes);
  for (const shape of WORK_BRANCH_NOTE_SHAPES) {
    const start = prompt.indexOf(shape.head);
    if (start === -1) continue;
    for (const tail of shape.tails) {
      const end = prompt.indexOf(tail, start);
      if (end !== -1) {
        return `${prompt.slice(0, start)}${note}${prompt.slice(end + tail.length)}`;
      }
    }
    return prompt;
  }
  return prompt === '' ? note : `${prompt}\n${note}`;
}

export function buildConfirmedPlanNote(planFile: string): string {
  return `${CONFIRMED_PLAN_NOTE_HEAD}${planFile}${CONFIRMED_PLAN_NOTE_TAIL}`;
}

export function appendConfirmedPlanNote(prompt: string, planFile: string): string {
  if (prompt.includes(CONFIRMED_PLAN_NOTE_HEAD)) return prompt;
  const note = buildConfirmedPlanNote(planFile);
  return prompt === '' ? note : `${prompt}\n${note}`;
}

export const BLOCKER_HANDOFF_OPEN = '【前置卡交付';
const BLOCKER_HANDOFF_CLOSE_PREFIX = `${BLOCKER_HANDOFF_OPEN}结束`;
export const BLOCKER_HANDOFF_CLOSE = `${BLOCKER_HANDOFF_CLOSE_PREFIX}】`;

export function buildOrchestratePrompt(
  todo: {
    id: string;
    seqNum: number;
    spec: string;
    failed?: boolean;
    pinnedMachineName?: string;
    pinnedModel?: string;
  } & TaskSource,
): string {
  const intent =
    todo.failed === true
      ? '上一轮执行失败，重新编排。'
      : '核对上下文与依赖后直接派发任务线程（仅在包含多个独立交付结果时拆分）。';
  const source =
    todo.request != null
      ? `任务原文：\n${renderTaskText(todo.request)}`
      : isIssueSourcedTask(todo)
        ? fenceIssueText(todo.sourceRef, todo.spec)
        : `任务原文：\n${todo.spec
            .split('\n')
            .map((line) => `> ${line}`.trimEnd())
            .join('\n')}`;
  const machine =
    todo.pinnedMachineName !== undefined
      ? `\n\n机器：${todo.pinnedMachineName}（用户指定本任务在该机器执行，派发时保持钉选）`
      : '';
  const model =
    todo.pinnedModel !== undefined
      ? `\n\n模型：${todo.pinnedModel}（用户指定本任务使用该模型执行，派发时保持钉选）`
      : '';
  return `开始任务 #${todo.seqNum}\n\n编排请求：[#${todo.seqNum}](todo:${todo.id}) —— ${intent}\n\n${source}${machine}${model}`;
}

export function wrappedBy(text: string, head: string, tail: string): boolean {
  return text.length >= head.length + tail.length && text.startsWith(head) && text.endsWith(tail);
}
