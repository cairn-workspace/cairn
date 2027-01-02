import { z } from 'zod';
import { ATTACHMENT_TOKEN_LINE, renderAttachmentTokensToLabels } from './attachment-token.js';
import { epochMs } from './common.js';
import { fenceIssueText, LINE_BREAKS, neutralizeIssueAttachmentTokens } from './issue-fence.js';
import { parseReplyQuotes, replyQuoteSources } from './reply-quote.js';

export const taskDecisionSchema = z.object({
  requestId: z.string(),
  question: z.string(),
  answer: z.string(),
  by: z.enum(['person', 'coordinator']),
  at: epochMs,
});
export type TaskDecision = z.infer<typeof taskDecisionSchema>;

export const TASK_REQUEST_DIFFICULTIES = ['easy', 'standard', 'hard'] as const;
export const TASK_REQUEST_PRIORITIES = ['first', 'normal'] as const;
export const TASK_SEGMENT_AUTHORS = ['owner', 'third-party'] as const;
export type TaskSegmentAuthor = (typeof TASK_SEGMENT_AUTHORS)[number];
export type TaskTitleAuthor = TaskSegmentAuthor | 'worker' | 'coordinator';

const span = z.enum(['whole', 'quote']);

export const taskSegmentSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('chat'),
    threadId: z.string().min(1),
    messageId: z.string().min(1),
    span,
  }),
  z.object({
    kind: z.literal('answer'),
    threadId: z.string().min(1),
    requestId: z.string().min(1),
    span,
  }),
  z.object({
    kind: z.literal('todo'),
    todoId: z.string().min(1),
    segment: z.number().int().min(0).nullable(),
    span,
  }),
  z.object({
    kind: z.literal('edit'),
    userId: z.string().min(1),
    at: z.number().int(),
    span: z.literal('whole'),
  }),
]);
export type TaskSegmentSource = z.infer<typeof taskSegmentSourceSchema>;

export const taskContextMessageSchema = z.object({
  threadId: z.string().min(1),
  messageId: z.string().min(1),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
});
export type TaskContextMessage = z.infer<typeof taskContextMessageSchema>;

export const taskReplyContextSchema = z.object({
  messages: z.array(taskContextMessageSchema),
  incomplete: z.boolean(),
});
export type TaskReplyContext = z.infer<typeof taskReplyContextSchema>;

export const taskSegmentSchema = z.object({
  source: taskSegmentSourceSchema,
  author: z.enum(TASK_SEGMENT_AUTHORS),
  sourceRef: z.string().nullable(),
  text: z.string(),
  context: taskReplyContextSchema.optional(),
});
export type TaskSegment = z.infer<typeof taskSegmentSchema>;

export const TASK_BRIEFING_MAX_CHARS = 20_000;

export const taskRequestSchema = z.object({
  segments: z.array(taskSegmentSchema).min(1),
  siblings: z.array(z.string().min(1)),
  difficulty: z.enum(TASK_REQUEST_DIFFICULTIES).nullable(),
  titleSource: z.enum(['owner', 'third-party', 'worker', 'coordinator']),
  titleSourceRef: z.string().nullable(),
  targetPaths: z.array(z.string().trim().min(1)).optional(),
  /** Legacy persisted field kept read-only for deserializing older SQLite rows. */
  briefing: z.string().trim().min(1).max(TASK_BRIEFING_MAX_CHARS).optional(),
});
export type TaskRequest = z.infer<typeof taskRequestSchema>;

export class RequestQuoteError extends Error {
  constructor(
    readonly quote: string,
    readonly matchedPrefix: string,
  ) {
    super(
      matchedPrefix === ''
        ? `quote not found in the cited text: "${quote}"`
        : `quote not found in the cited text: "${quote}"; the cited text only matches up to "${matchedPrefix}"`,
    );
  }
}

export class AmbiguousQuoteError extends RequestQuoteError {
  constructor(quote: string) {
    super(quote, '');
    this.message = `quote matches cited segments with different authors: "${quote}"`;
  }
}

const blockquote = (text: string) =>
  text
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n');

export function renderReplyText(text: string): string {
  const parsed = parseReplyQuotes(text);
  if (parsed === null) return text;
  return [
    ...parsed.quotes.flatMap((quote) => [
      blockquote(renderAttachmentTokensToLabels(quote.quote)),
      quote.reply,
    ]),
    parsed.body,
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}

const FORWARDED_OWNER_OPEN = '[Forwarded verbatim from the owner]';
const FORWARDED_OWNER_CLOSE = '[End of forwarded owner message]';
const OWNER_ATTACHMENTS_MARKER = '[Owner attachments from this message]';
const COORDINATOR_CONTEXT_OPEN = '[Context from Coordinator]';
const COORDINATOR_CONTEXT_CLOSE = '[End of Coordinator context]';
const COORDINATOR_BRIEFING_OPEN_PREFIX = '[Briefing from the Coordinator:';
const COORDINATOR_BRIEFING_CLOSE = '[End of Coordinator briefing]';
const FORWARDED_ATTACHMENT_LINE =
  /^ {0,3}(?:!?\[[^\]\n]*\]\(attachment:[^)\s]+\)|attachment:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+\.[a-z0-9]{1,10})?)\s*$/;

const FORMAT_CHARS = /\p{Cf}/gu;
const RESERVED_MARKER_PREFIXES = [
  FORWARDED_OWNER_OPEN,
  FORWARDED_OWNER_CLOSE,
  OWNER_ATTACHMENTS_MARKER,
  COORDINATOR_CONTEXT_OPEN,
  COORDINATOR_CONTEXT_CLOSE,
  COORDINATOR_BRIEFING_OPEN_PREFIX,
  COORDINATOR_BRIEFING_CLOSE,
  '[Shared Read-Only Helper Constraint]',
] as const;

function sanitizeCoordinatorMarkerLines(text: string): string {
  return text
    .replace(LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => {
      const normalized = line.replace(FORMAT_CHARS, '').trimStart();
      const lower = normalized.toLowerCase();
      const forged = RESERVED_MARKER_PREFIXES.some((prefix) =>
        lower.startsWith(prefix.toLowerCase()),
      );
      return forged ? `> ${line}` : line;
    })
    .join('\n');
}

function quoteOwnerSegmentText(text: string): string {
  const quoted = text
    .replace(LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => (ATTACHMENT_TOKEN_LINE.test(line) ? line : `> ${line}`.trimEnd()))
    .join('\n');
  return `${FORWARDED_OWNER_OPEN}\n${quoted}\n${FORWARDED_OWNER_CLOSE}`;
}

function unquoteOwnerLine(line: string): string {
  if (line === '>') return '';
  return line.startsWith('> ') ? line.slice(2) : line;
}

function stripClosedMarkerBlock(
  text: string,
  isOpen: (line: string) => boolean,
  isClose: (line: string) => boolean,
): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (isOpen(line)) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (isClose(lines[j] ?? '')) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        removed = true;
        i = closeIdx;
        continue;
      }
    }
    out.push(line);
  }
  return removed ? out.join('\n') : text;
}

function stripOwnerAttachmentsMarker(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === OWNER_ATTACHMENTS_MARKER) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && (lines[nextIdx] ?? '').trim() === '') {
        nextIdx++;
      }
      if (nextIdx < lines.length && FORWARDED_ATTACHMENT_LINE.test(lines[nextIdx] ?? '')) {
        removed = true;
        continue;
      }
    }
    out.push(line);
  }
  if (!removed) return text;
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const SHARED_HELPER_CONSTRAINT_OPEN = '[Shared Read-Only Helper Constraint]';

function stripInjectedWorkerMarkers(text: string): string {
  let current = text;
  let removed = false;
  if (current.startsWith(SHARED_HELPER_CONSTRAINT_OPEN)) {
    const task = current.split('\n').slice(1).join('\n').trim();
    if (task !== '') {
      current = task;
      removed = true;
    }
  }
  const withoutContext = stripClosedMarkerBlock(
    current,
    (line) => line.trim() === COORDINATOR_CONTEXT_OPEN,
    (line) => line.trim() === COORDINATOR_CONTEXT_CLOSE,
  );
  if (withoutContext !== current && withoutContext.trim() !== '') {
    current = withoutContext;
    removed = true;
  }
  const withoutBriefing = stripClosedMarkerBlock(
    current,
    (line) => line.trimStart().startsWith(COORDINATOR_BRIEFING_OPEN_PREFIX),
    (line) => line.trim() === COORDINATOR_BRIEFING_CLOSE,
  );
  if (withoutBriefing !== current && withoutBriefing.trim() !== '') {
    current = withoutBriefing;
    removed = true;
  }
  const withoutAttachmentsHeader = stripOwnerAttachmentsMarker(current);
  if (withoutAttachmentsHeader !== current) {
    current = withoutAttachmentsHeader;
    removed = true;
  }
  if (!removed) return text;
  return current.replace(/\n{3,}/g, '\n\n').trim();
}

export function extractCoordinatorBriefing(prompt: string): string | undefined {
  const lines = prompt.split('\n');
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trimStart().startsWith(COORDINATOR_BRIEFING_OPEN_PREFIX)) continue;
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if ((lines[j] ?? '').trim() === COORDINATOR_BRIEFING_CLOSE) {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx === -1) continue;
    const body = lines
      .slice(i + 1, closeIdx)
      .join('\n')
      .trim();
    if (body !== '') blocks.push(body);
    i = closeIdx;
  }
  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

export function carriesOwnerWords(prompt: string): boolean {
  const lines = prompt.split('\n');
  const open = lines.indexOf(FORWARDED_OWNER_OPEN);
  return open !== -1 && lines.indexOf(FORWARDED_OWNER_CLOSE, open) !== -1;
}

export function ownerWordsOfWorkerPrompt(prompt: string): string {
  const blocks: string[] = [];
  let open: string[] | null = null;
  for (const line of prompt.split('\n')) {
    if (open === null) {
      if (line === FORWARDED_OWNER_OPEN) open = [];
      continue;
    }
    if (line === FORWARDED_OWNER_CLOSE) {
      blocks.push(open.join('\n'));
      open = null;
      continue;
    }
    open.push(unquoteOwnerLine(line));
  }
  return blocks.length === 0
    ? stripInjectedWorkerMarkers(prompt)
    : blocks.map((block) => stripOwnerAttachmentsMarker(block)).join('\n\n');
}

function renderTaskSegmentsAndBriefing(
  request: Pick<TaskRequest, 'segments' | 'briefing' | 'targetPaths'>,
  quoteOwner: boolean,
): string {
  const parts: string[] = [];
  const shown = new Set<string>();
  let fence: { ref: string | null; texts: string[] } | null = null;
  const flush = () => {
    if (fence !== null) parts.push(fenceIssueText(fence.ref, fence.texts.join('\n\n')));
    fence = null;
  };
  for (const segment of request.segments) {
    if (segment.author === 'third-party') {
      if (fence !== null && fence.ref === segment.sourceRef) fence.texts.push(segment.text);
      else {
        flush();
        fence = { ref: segment.sourceRef, texts: [segment.text] };
      }
      continue;
    }
    flush();
    const wholeChatKey =
      segment.source.kind === 'chat' && segment.source.span === 'whole'
        ? `${segment.source.threadId}:${segment.source.messageId}`
        : null;
    if (segment.context !== undefined) {
      const context = segment.context.messages.flatMap((message) => {
        const key = `${message.threadId}:${message.messageId}`;
        if (shown.has(key)) return [];
        shown.add(key);
        const text =
          message.role === 'assistant'
            ? renderAttachmentTokensToLabels(message.text)
            : renderReplyText(message.text);
        return [`${message.role === 'user' ? 'Owner' : 'Coordinator'}:\n${text}`];
      });
      if (segment.context.incomplete) context.push('Some quoted source context is unavailable.');
      if (context.length > 0)
        parts.push(
          `[Context from Coordinator]\n${context.join('\n\n')}\n[End of Coordinator context]`,
        );
    }
    if (wholeChatKey !== null && shown.has(wholeChatKey)) continue;
    const text = renderReplyText(segment.text);
    if (quoteOwner) {
      parts.push(quoteOwnerSegmentText(text));
    } else {
      parts.push(segment.source.span === 'quote' ? blockquote(text) : text);
    }
    if (wholeChatKey !== null) shown.add(wholeChatKey);
  }
  flush();
  if (request.targetPaths !== undefined && request.targetPaths.length > 0) {
    parts.push(`[Known paths]\n${request.targetPaths.map((p) => `- ${p}`).join('\n')}`);
  }
  if (request.briefing !== undefined)
    parts.push(
      `[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${sanitizeCoordinatorMarkerLines(neutralizeIssueAttachmentTokens(request.briefing))}\n[End of Coordinator briefing]`,
    );
  return parts.join('\n\n');
}

export function renderTaskText(
  request: Pick<TaskRequest, 'segments' | 'briefing' | 'targetPaths'>,
): string {
  return renderTaskSegmentsAndBriefing(request, false);
}

export function renderForwardedWorkerPrompt(
  request: Pick<TaskRequest, 'segments' | 'briefing' | 'targetPaths'>,
): string {
  return renderTaskSegmentsAndBriefing(request, true);
}

export function renderForwardedSteerText(input: {
  readonly ownerMessages: readonly string[];
  readonly coordinatorNote?: string | undefined;
}): string {
  const parts: string[] = [];
  for (const raw of input.ownerMessages) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    parts.push(quoteOwnerSegmentText(renderReplyText(trimmed)));
  }
  const note = input.coordinatorNote?.trim() ?? '';
  if (parts.length === 0) {
    return input.coordinatorNote !== undefined
      ? sanitizeCoordinatorMarkerLines(input.coordinatorNote)
      : '';
  }
  if (note !== '') {
    parts.push(
      `[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${sanitizeCoordinatorMarkerLines(note)}\n[End of Coordinator briefing]`,
    );
  }
  return parts.join('\n\n');
}

export function segmentKey(source: TaskSegmentSource): string {
  switch (source.kind) {
    case 'chat':
      return `chat:${source.messageId}`;
    case 'answer':
      return `answer:${source.requestId}`;
    case 'todo':
      return `todo:${source.todoId}:${source.segment ?? 'text'}`;
    case 'edit':
      return `edit:${source.userId}:${source.at}`;
  }
}

function longestMatchedPrefix(text: string, quote: string): string {
  let length = 0;
  while (length < quote.length && text.includes(quote.slice(0, length + 1))) length += 1;
  return quote.slice(0, length);
}

export interface CitedSegment {
  segment: TaskSegment;
  quoteSource: TaskSegmentSource;
}

export function quoteSegments(
  cited: readonly CitedSegment[],
  quotes: readonly string[],
): TaskSegment[] {
  const located = quotes.map((raw) => {
    const wanted = raw.normalize('NFC').trim();
    const matches = cited
      .map((c, index) => ({ c, index }))
      .filter(({ c }) => wanted !== '' && c.segment.text.normalize('NFC').includes(wanted));
    if (matches.length === 0) {
      const best = cited
        .map((c) => longestMatchedPrefix(c.segment.text.normalize('NFC'), wanted))
        .sort((a, b) => b.length - a.length)[0];
      throw new RequestQuoteError(raw, best ?? '');
    }
    if (new Set(matches.map(({ c }) => c.segment.author)).size > 1) {
      throw new AmbiguousQuoteError(raw);
    }
    const { index } = matches[0] as { c: CitedSegment; index: number };
    const at = cited[index]?.segment.text.normalize('NFC').indexOf(wanted) ?? 0;
    return { index, at, wanted };
  });
  return located
    .sort((a, b) => a.index - b.index || a.at - b.at)
    .map(({ index, wanted }) => {
      const from = cited[index] as CitedSegment;
      const sources = replyQuoteSources(wanted);
      const citedSources = replyQuoteSources(from.segment.text);
      return {
        source: { ...from.quoteSource, span: 'quote' } as TaskSegmentSource,
        author: from.segment.author,
        sourceRef: from.segment.sourceRef,
        text: wanted,
        ...(from.segment.context !== undefined &&
        sources.length > 0 &&
        sources.length === citedSources.length &&
        sources.every((source, i) => source !== null && source === citedSources[i])
          ? { context: from.segment.context }
          : {}),
      };
    });
}

export function uncoveredText(
  cited: readonly CitedSegment[],
  quoted: readonly TaskSegment[],
): string[] {
  return cited.flatMap((c) => {
    const text = c.segment.text.normalize('NFC');
    const key = segmentKey({ ...c.quoteSource, span: 'quote' } as TaskSegmentSource);
    const covered = new Array<boolean>(text.length).fill(false);
    for (const q of quoted) {
      if (segmentKey(q.source) !== key) continue;
      let from = text.indexOf(q.text);
      while (from !== -1) {
        covered.fill(true, from, from + q.text.length);
        from = text.indexOf(q.text, from + 1);
      }
    }
    return text
      .split('')
      .map((unit, i) => (covered[i] ? '\n' : unit))
      .join('')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /[\p{L}\p{N}]/u.test(line));
  });
}
