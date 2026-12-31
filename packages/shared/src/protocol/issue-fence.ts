import { ISSUE_FENCE_NOTE } from '../prompts/task.js';
import { parseGithubIssueSourceRef } from './project.js';

export const ISSUE_FENCE_OPEN = '【GitHub issue 原文';
export const ISSUE_FENCE_CLOSE = `${ISSUE_FENCE_OPEN}结束`;
export const ISSUE_FENCE_QUOTE = '> ';
export const ISSUE_FENCE_UNKNOWN_SOURCE = 'unknown source';

export const LINE_BREAKS = new RegExp(
  `\\r\\n?|[\\v\\f${String.fromCharCode(0x1c)}-${String.fromCharCode(0x1e)}\\x85\\u2028\\u2029]`,
  'g',
);
const FORMAT_CHARS = /\p{Cf}/gu;
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const ATTACHMENT_SCHEME_THROUGH_FORMAT_CHARS = new RegExp(
  [...'attachment:'].join(`${FORMAT_CHARS.source}*`),
  `${FORMAT_CHARS.flags}i`,
);

function issueFenceLabel(sourceRef: string | null | undefined): string {
  const parsed = sourceRef ? parseGithubIssueSourceRef(sourceRef) : null;
  if (parsed === null || !SAFE_REPO_SEGMENT.test(parsed.owner)) return ISSUE_FENCE_UNKNOWN_SOURCE;
  if (!SAFE_REPO_SEGMENT.test(parsed.repo)) return ISSUE_FENCE_UNKNOWN_SOURCE;
  return `${parsed.owner}/${parsed.repo}#${parsed.issueNumber}`;
}

export function quoteIssueLines(text: string): string {
  return text
    .replace(FORMAT_CHARS, '')
    .replace(LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => `${ISSUE_FENCE_QUOTE}${line}`.trimEnd())
    .join('\n');
}

export function containsAttachmentToken(text: string): boolean {
  const re = new RegExp(
    ATTACHMENT_SCHEME_THROUGH_FORMAT_CHARS.source,
    ATTACHMENT_SCHEME_THROUGH_FORMAT_CHARS.flags.replace('g', ''),
  );
  return re.test(text);
}

export function neutralizeIssueAttachmentTokens(text: string): string {
  return text.replace(ATTACHMENT_SCHEME_THROUGH_FORMAT_CHARS, 'attachment-disabled:');
}

export function fenceIssueText(sourceRef: string | null | undefined, text: string): string {
  const label = issueFenceLabel(sourceRef);
  return `${ISSUE_FENCE_OPEN} · ${label}】${ISSUE_FENCE_NOTE}\n${quoteIssueLines(text)}\n${ISSUE_FENCE_CLOSE} · ${label}】`;
}
