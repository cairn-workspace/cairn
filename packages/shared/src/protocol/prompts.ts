import {
  DECISIONS_BLOCK_CLOSE,
  DECISIONS_BLOCK_OPEN,
  ISSUE_TEXT_OMITTED,
  MACHINE_TOOL_FENCE_NOTE,
  ORCHESTRATE_INTENT,
  RESTART_FEEDBACK_TRUNCATED,
  RESTART_PROMPT_SHAPE,
  RETRY_LESSON_TRUNCATED,
  RETRY_LESSONS_SHAPE,
} from '../prompts/task.js';
import { findHistoryMarker } from './history-marker.js';
import {
  containsAttachmentToken,
  fenceIssueText,
  ISSUE_FENCE_CLOSE,
  ISSUE_FENCE_OPEN,
  ISSUE_FENCE_QUOTE,
  ISSUE_FENCE_UNKNOWN_SOURCE,
  LINE_BREAKS,
  neutralizeIssueAttachmentTokens,
  quoteIssueLines,
} from './issue-fence.js';
import { MAIL_WAKE_PROVENANCE_RE } from './markers.js';
import { TRANSCRIPT_PROMPT_ROW_ID_PREFIX } from './prompt-markers.js';

export {
  containsAttachmentToken,
  fenceIssueText,
  ISSUE_FENCE_OPEN,
  ISSUE_FENCE_UNKNOWN_SOURCE,
  neutralizeIssueAttachmentTokens,
  quoteIssueLines,
};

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

const MACHINE_TOOL_FENCE_OPEN = '[text from this computer';
const MACHINE_TOOL_FENCE_CLOSE = '[end of text from this computer';

export function fenceMachineToolText(tool: string, text: string): string {
  const safe = tool.replace(/[^\p{L}\p{N}._-]/gu, '') || 'unknown';
  return `${MACHINE_TOOL_FENCE_OPEN} · ${safe}] ${MACHINE_TOOL_FENCE_NOTE}\n${quoteIssueLines(neutralizeIssueAttachmentTokens(text))}\n${MACHINE_TOOL_FENCE_CLOSE} · ${safe}]`;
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

export const RESTART_FEEDBACK_MAX_CHARS = 4_000;

export function buildRestartPrompt(feedback: string): string {
  let embedded = feedback;
  if (feedback.length > RESTART_FEEDBACK_MAX_CHARS) {
    embedded = feedback.slice(0, RESTART_FEEDBACK_MAX_CHARS);
    if (/[\uD800-\uDBFF]$/.test(embedded)) embedded = embedded.slice(0, -1);
    embedded = `${embedded}${RESTART_FEEDBACK_TRUNCATED}`;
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

export function withRetryLessons(instruction: string, lessons: string | null): string {
  return lessons === null ? instruction : `${instruction}\n\n${lessons}`;
}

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
  const intent = todo.failed === true ? ORCHESTRATE_INTENT.failed : ORCHESTRATE_INTENT.first;
  const source =
    todo.request != null
      ? `Task text:\n${renderTaskText(todo.request)}`
      : isIssueSourcedTask(todo)
        ? fenceIssueText(todo.sourceRef, todo.spec)
        : `Task text:\n${todo.spec
            .split('\n')
            .map((line) => `> ${line}`.trimEnd())
            .join('\n')}`;
  const machine =
    todo.pinnedMachineName !== undefined
      ? `\n\nMachine: ${todo.pinnedMachineName} (the user chose it for this task; keep it when you dispatch)`
      : '';
  const model =
    todo.pinnedModel !== undefined
      ? `\n\nModel: ${todo.pinnedModel} (the user chose it for this task; keep it when you dispatch)`
      : '';
  return `开始任务 #${todo.seqNum}\n\n编排请求：[#${todo.seqNum}](todo:${todo.id}) —— ${intent}\n\n${source}${machine}${model}`;
}

export function wrappedBy(text: string, head: string, tail: string): boolean {
  return text.length >= head.length + tail.length && text.startsWith(head) && text.endsWith(tail);
}
