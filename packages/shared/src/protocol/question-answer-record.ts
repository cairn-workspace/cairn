import { z } from 'zod';
import { stripNegatedActions } from '../tools/chinese-detection-patterns.js';
import { parseAttachmentTokenLines } from './attachment-token.js';
import { QUESTION_ANSWER_FOLLOWUP_PREFIX } from './markers.js';

export const WORKER_QA_OPEN_LINE = 'The owner answered the question that paused this work.';
export const WORKER_QA_CLOSE_LINE =
  'Use that answer and resume the work; ask again only if the answer is genuinely insufficient.';

export const questionAnswerRecordItemSchema = z.object({
  header: z.string(),
  question: z.string(),
  answerText: z.string(),
  attachments: z.array(z.string().min(1)).optional(),
});
export type QuestionAnswerRecordItem = z.infer<typeof questionAnswerRecordItemSchema>;

export const questionAnswerRecordPayloadSchema = z.object({
  requestId: z.string().min(1),
  source: z.enum(['worker', 'coordinator']).optional(),
  items: z.array(questionAnswerRecordItemSchema).min(1),
});
export type QuestionAnswerRecordPayload = z.infer<typeof questionAnswerRecordPayloadSchema>;

export interface QuestionAnswerCardLike {
  readonly questions: readonly {
    readonly header: string;
    readonly question: string;
    readonly options?: readonly { readonly label: string; readonly action?: string }[] | undefined;
  }[];
  /** Set on a merge card: the one option that starts the merge. */
  readonly merge?: { readonly option: string } | undefined;
  readonly answers:
    | readonly {
        readonly header?: string | undefined;
        readonly text?: string | undefined;
        readonly choices?: readonly string[] | undefined;
        readonly attachments?: readonly string[] | undefined;
      }[]
    | null;
}

export function buildQuestionAnswerRecordPayload(
  content: QuestionAnswerCardLike,
  requestId: string,
  source: 'worker' | 'coordinator' = 'worker',
): QuestionAnswerRecordPayload | null {
  const cleanRequestId = requestId.trim();
  if (!cleanRequestId || content.questions.length === 0) return null;
  const items: QuestionAnswerRecordItem[] = content.questions.map((question, index) => {
    const answer = content.answers?.[index];
    const answerText = (answer?.text ?? answer?.choices?.join('、') ?? '').trim();
    const attachments = (answer?.attachments ?? [])
      .map((item) => item.trim())
      .filter((item) => item !== '');
    return {
      header: question.header,
      question: question.question,
      answerText,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  });
  return {
    requestId: cleanRequestId,
    source,
    items,
  };
}

function splitAnswerTextAndTokens(lines: readonly string[]): {
  answerText: string;
  attachments: string[];
} {
  const textLines: string[] = [];
  const attachments: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const refs = parseAttachmentTokenLines(trimmed);
    if (refs.length === 1 && refs[0]?.line === trimmed) {
      attachments.push(trimmed);
    } else {
      textLines.push(line);
    }
  }
  return {
    answerText: textLines.join('\n').trim(),
    attachments,
  };
}

export function parseLegacyQuestionAnswerPrompt(
  rawText: string,
  clientMessageId?: string | null,
): QuestionAnswerRecordPayload | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(WORKER_QA_OPEN_LINE)) return null;
  const closeIdx = trimmed.indexOf(WORKER_QA_CLOSE_LINE);
  if (closeIdx <= WORKER_QA_OPEN_LINE.length) return null;
  const inner = trimmed
    .slice(WORKER_QA_OPEN_LINE.length, closeIdx)
    .replace(/^\r?\n/, '')
    .replace(/\r?\n$/, '');
  if (inner.trim() === '') return null;
  const lines = inner.split(/\r?\n/);
  const items: QuestionAnswerRecordItem[] = [];
  let current: {
    header: string;
    questionLines: string[];
    answerLines: string[];
    inAnswer: boolean;
  } | null = null;
  const flush = () => {
    if (!current) return;
    const { answerText, attachments } = splitAnswerTextAndTokens(current.answerLines);
    items.push({
      header: current.header.trim(),
      question: current.questionLines.join('\n').trim(),
      answerText,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    current = null;
  };
  for (const line of lines) {
    if (line.startsWith('- ')) {
      flush();
      const rest = line.slice(2);
      const colonIdx = rest.indexOf(': ');
      if (colonIdx <= 0) return null;
      current = {
        header: rest.slice(0, colonIdx),
        questionLines: [rest.slice(colonIdx + 2)],
        answerLines: [],
        inAnswer: false,
      };
      continue;
    }
    if (!current) return null;
    if (!current.inAnswer && line.startsWith('  Answer: ')) {
      current.inAnswer = true;
      current.answerLines.push(line.slice('  Answer: '.length));
      continue;
    }
    if (!current.inAnswer && line === '  Answer:') {
      current.inAnswer = true;
      current.answerLines.push('');
      continue;
    }
    const stripped = line.startsWith('  ') ? line.slice(2) : line;
    if (current.inAnswer) current.answerLines.push(stripped);
    else current.questionLines.push(stripped);
  }
  flush();
  if (items.length === 0) return null;
  const cid = (clientMessageId ?? '').trim();
  const requestId = cid.startsWith(QUESTION_ANSWER_FOLLOWUP_PREFIX)
    ? cid.slice(QUESTION_ANSWER_FOLLOWUP_PREFIX.length) || 'legacy-question'
    : 'legacy-question';
  return {
    requestId,
    source: 'worker',
    items,
  };
}

const MERGE_QUESTION_RE =
  /合并|合入|入队|merge\s+queue|\b(?:merge|land|ship)\b|pull\s*request|\bPR\s*#\d+/i;
const MERGE_DECLINE_OR_HOLD_RE =
  /暂不|先别|不要|不合|稍后|等待|先改|先修改|修改|调整|退回|保留\s*draft|取消|拒绝|跳过|\b(?:hold|wait|defer|later|revise|adjust|reject|decline|cancel|skip|draft|don['’]t|do\s+not|no)\b/i;
const MERGE_AFFIRM_RE =
  /合并|合入|批准|同意|通过|确认|准许|可以合|\b(?:approve|approved|merge|land|ship|proceed|lgtm)\b/i;

export function isMergeApprovalQuestionAnswer(content: QuestionAnswerCardLike): boolean {
  if (!content.answers || content.answers.length === 0) return false;
  if (content.merge !== undefined) {
    return content.answers[0]?.choices?.includes(content.merge.option) === true;
  }
  for (let i = 0; i < content.questions.length; i += 1) {
    const q = content.questions[i];
    const ans = content.answers[i];
    if (!q || !ans) continue;
    const promptText = [q.header, q.question, ...(q.options ?? []).map((o) => o.label)].join(' ');
    if (!MERGE_QUESTION_RE.test(promptText)) continue;
    const selectedChoices = ans.choices ?? [];
    const selectedMergeAction = selectedChoices.some((label) =>
      (q.options ?? []).some((opt) => opt.label === label && opt.action === 'merge'),
    );
    if (selectedMergeAction) return true;
    const rawReply = (ans.text ?? selectedChoices.join(' ')).trim();
    if (rawReply === '') continue;
    if (MERGE_DECLINE_OR_HOLD_RE.test(rawReply)) continue;
    const affirmativeText = stripNegatedActions(rawReply);
    if (MERGE_AFFIRM_RE.test(affirmativeText)) return true;
  }
  return false;
}
