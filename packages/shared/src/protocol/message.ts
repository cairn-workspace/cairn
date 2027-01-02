import { z } from 'zod';
import { approvalDecisionSchema } from '../i18n/approval-choice.js';
import { fill } from '../i18n/ui/fill.js';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { messageTokenUsageSchema } from '../models/token-usage.js';
import {
  AFFIRMATIVE_OPTION_ZH,
  stripNegatedActions,
  UNSAFE_DESCRIPTION_ACTION_ZH,
  UNSAFE_OPTION_ACTION_ZH,
  UNSAFE_QUESTION_CONTEXT_ZH,
} from '../tools/chinese-detection-patterns.js';
import {
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  AGENT_TURN_END_REASON,
  OAR_TASK_ENDED_REASON,
} from './agent-text.js';
import {
  isImageAttachmentExt,
  normalizeQuestionAttachmentText,
  parseAttachmentTokenLines,
  renderAttachmentRefsToLabels,
  stripAttachmentTokensForQuestion,
} from './attachment-token.js';
import { activeRunSchema, holdingUpdatesStateSchema } from './chief.js';
import { epochMs, phaseSchema, recordId } from './common.js';
import { machineOfflineReasonSchema } from './machine.js';
import { runtimeBlockSchema } from './runtime-block.js';
import { stepActivitySchema } from './step.js';
import { oarSessionStatusSchema } from './stream.js';
import { workspaceFilePathSchema } from './workspace-file.js';

export const messageRoleSchema = z.enum(['system', 'user', 'assistant']);
export type MessageRole = z.infer<typeof messageRoleSchema>;

export const messageRecordSchema = z
  .object({
    role: messageRoleSchema,
    content: z.unknown(),
  })
  .loose();
export type MessageRecord = z.infer<typeof messageRecordSchema>;

export const TRANSCRIPT_USER_ORIGINS = ['task-prompt', 'synthetic', 'user'] as const;
export type TranscriptUserOrigin = (typeof TRANSCRIPT_USER_ORIGINS)[number];

export const transcriptRowSchema = messageRecordSchema.extend({
  id: recordId,
  createdAt: epochMs,
  actor: z.string().nullish(),
  origin: z.enum(TRANSCRIPT_USER_ORIGINS).nullish(),
  clientMessageId: z.string().nullish(),
  workspaceFileLinks: z.literal(true).optional(),
  workspaceFilePaths: z.array(workspaceFilePathSchema).optional(),
  tokenUsage: messageTokenUsageSchema.optional(),
});
export type TranscriptRow = z.infer<typeof transcriptRowSchema>;

export const MERGE_ANNOUNCEMENT = UI_SHARED['message.merge_announcement'].zh;

export const REVIEW_ANNOUNCEMENT = UI_SHARED['message.review_announcement'].zh;

export const CONFIRM_ANNOUNCEMENT = UI_SHARED['message.confirm_announcement'].zh;

export const DONE_ANNOUNCEMENT = UI_SHARED['message.done_announcement'].zh;

export const VERIFY_ANNOUNCEMENT = UI_SHARED['message.verify_announcement'].zh;

export const SPLIT_ANNOUNCEMENT = UI_SHARED['message.split_announcement'].zh;

export const GATE_ANNOUNCEMENTS: readonly string[] = [
  MERGE_ANNOUNCEMENT,
  REVIEW_ANNOUNCEMENT,
  CONFIRM_ANNOUNCEMENT,
  DONE_ANNOUNCEMENT,
  VERIFY_ANNOUNCEMENT,
  SPLIT_ANNOUNCEMENT,
];

export const REVIEW_VERDICT_KIND = 'review_verdict';

export const VERIFY_VERDICT_KIND = 'verify_verdict';

export const RESEARCH_REQUESTED_KIND = 'research-requested';
export const RESEARCH_REPORT_KIND = 'research-report';
export const RESEARCH_TIMEOUT_KIND = 'research-timeout';
export const RESEARCH_INJECT_MAX_BYTES = 2_400;

export const researchRequestedMessageSchema = z.object({
  kind: z.literal(RESEARCH_REQUESTED_KIND),
  todoId: z.string(),
  round: z.number().int().nonnegative(),
});
export type ResearchRequestedMessage = z.infer<typeof researchRequestedMessageSchema>;

export const researchReportMessageSchema = z.object({
  kind: z.literal(RESEARCH_REPORT_KIND),
  attachmentId: z.string(),
  todoId: z.string(),
  round: z.number().int().nonnegative(),
  acceptedAudit: z.string().min(1).optional(),
});
export type ResearchReportMessage = z.infer<typeof researchReportMessageSchema>;

export const researchTimeoutMessageSchema = z.object({
  kind: z.literal(RESEARCH_TIMEOUT_KIND),
  todoId: z.string(),
  round: z.number().int().nonnegative(),
});
export type ResearchTimeoutMessage = z.infer<typeof researchTimeoutMessageSchema>;

export const COMPACTION_ROW_KIND = 'compaction';
export const THREAD_REPORT_KIND = 'thread-report';
export const THREAD_MESSAGE_KIND = 'thread-message';
export const OAR_QUOTA_WAIT_KIND = 'oar_quota_wait';
export const CONTEXT_RESET_ROW_KIND = 'context-reset';

export const compactionSummaryTaskRefSchema = z.object({
  todoId: z.string().nullable().optional(),
  title: z.string().min(1).max(300),
  note: z.string().max(500).optional(),
});
export type CompactionSummaryTaskRef = z.infer<typeof compactionSummaryTaskRefSchema>;

export const compactionSummaryNarrativeItemSchema = z.object({
  label: z.string().max(80).optional(),
  text: z.string().min(1).max(1000),
});
export type CompactionSummaryNarrativeItem = z.infer<typeof compactionSummaryNarrativeItemSchema>;

export const compactionSummarySchema = z.object({
  lead: z.string().max(1000),
  decisions: z.array(z.string().min(1).max(1000)).max(30).default([]),
  tasks: z.array(compactionSummaryTaskRefSchema).max(30).default([]),
  pending: z.array(z.string().min(1).max(1000)).max(20).default([]),
  narrative: z.array(compactionSummaryNarrativeItemSchema).max(30).default([]),
  clues: z.array(z.string().min(1).max(500)).max(30).default([]),
  memoryCount: z.number().int().nonnegative().optional(),
  source: z.enum(['model', 'deterministic']).default('model'),
  generatedAt: z.number().int(),
  startAt: z.number().int().nullable().optional(),
  endAt: z.number().int().nullable().optional(),
  messageCount: z.number().int().nonnegative().optional(),
});
export type CompactionSummary = z.infer<typeof compactionSummarySchema>;

export const compactionRowContentSchema = z.object({
  kind: z.literal(COMPACTION_ROW_KIND),
  firstKept: z.string().max(200),
  entries: z.number().int().nonnegative(),
  boundaryAt: z.number().int().nullable(),
  reason: z.string().max(64).optional(),
  summary: compactionSummarySchema.optional(),
  summaryText: z.string().min(1).optional(),
});
export type CompactionRowContent = z.infer<typeof compactionRowContentSchema>;

export const compactionSummaryLiveTaskSchema = z.object({
  todoId: z.string().nullable(),
  title: z.string(),
  phase: phaseSchema.nullable(),
  note: z.string().nullable(),
});
export type CompactionSummaryLiveTask = z.infer<typeof compactionSummaryLiveTaskSchema>;

export const compactionSummaryViewSchema = compactionSummarySchema.extend({
  tasks: z.array(compactionSummaryLiveTaskSchema),
});
export type CompactionSummaryView = z.infer<typeof compactionSummaryViewSchema>;

export const compactionSummaryResponseSchema = z.object({
  markerId: z.string(),
  empty: z.boolean(),
  summary: compactionSummaryViewSchema.nullable(),
});
export type CompactionSummaryResponse = z.infer<typeof compactionSummaryResponseSchema>;

export const CHIEF_TURN_ERROR_KIND = 'chief_turn_error';
export const chiefTurnErrorContentSchema = z.object({
  kind: z.literal(CHIEF_TURN_ERROR_KIND),
  message: z.string(),
  providerId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  failureCode: z.string().optional(),
  waitMs: z.number().int().positive().optional(),
  block: runtimeBlockSchema.optional(),
});
export type ChiefTurnErrorContent = z.infer<typeof chiefTurnErrorContentSchema>;

export const CHIEF_DIGEST_KIND = 'chief_digest';
export const CHIEF_DIGEST_ROW_ID_PREFIX = 'chief-digest-';
export const CHIEF_DIGEST_GROUPS = ['decided', 'done', 'open', 'remembered'] as const;
export const chiefDigestGroupSchema = z.enum(CHIEF_DIGEST_GROUPS);
export type ChiefDigestGroup = z.infer<typeof chiefDigestGroupSchema>;

export const chiefDigestItemSchema = z.object({
  group: chiefDigestGroupSchema,
  text: z.string().min(1).max(400),
  reason: z.string().max(400),
  memory: z.object({ id: z.string(), agentId: z.string() }).optional(),
});
export type ChiefDigestItem = z.infer<typeof chiefDigestItemSchema>;

export const chiefDigestContentSchema = z.object({
  kind: z.literal(CHIEF_DIGEST_KIND),
  reason: z.enum(['daily', 'threshold']),
  coversUntil: z.number(),
  coversThrough: z.string().optional(),
  madeAt: z.number(),
  items: z.array(chiefDigestItemSchema),
});
export type ChiefDigestContent = z.infer<typeof chiefDigestContentSchema>;

export const CHIEF_TURN_STOPPED_KIND = 'chief_turn_stopped';
export const chiefTurnStoppedContentSchema = z.object({
  kind: z.literal(CHIEF_TURN_STOPPED_KIND),
  todos: z.array(z.object({ id: z.string(), seq: z.number().int(), title: z.string() })),
});
export type ChiefTurnStoppedContent = z.infer<typeof chiefTurnStoppedContentSchema>;

export const CHIEF_MODEL_FALLBACK_KIND = 'chief_model_fallback';
export const chiefModelFallbackReasonSchema = z.enum([
  'quota',
  'model_unavailable',
  'auth',
  'capacity',
  'provider_outage',
  'network',
]);
export type ChiefModelFallbackReason = z.infer<typeof chiefModelFallbackReasonSchema>;
export const chiefModelFallbackContentSchema = z.object({
  kind: z.literal(CHIEF_MODEL_FALLBACK_KIND),
  from: z.string(),
  to: z.string(),
  stepId: z.string(),
  reason: chiefModelFallbackReasonSchema.optional(),
  announced: z.boolean().optional(),
});
export type ChiefModelFallbackContent = z.infer<typeof chiefModelFallbackContentSchema>;

export const CHIEF_TURN_MACHINE_KIND = 'chief_turn_machine';
export const chiefTurnMachineContentSchema = z.object({
  kind: z.literal(CHIEF_TURN_MACHINE_KIND),
  stepId: z.string(),
  machineId: z.string(),
  fallbackFromMachineId: z.string().optional(),
});
export type ChiefTurnMachineContent = z.infer<typeof chiefTurnMachineContentSchema>;

export const CHIEF_MODEL_RESTORED_KIND = 'chief_model_restored';
export const chiefModelRestoredContentSchema = z.object({
  kind: z.literal(CHIEF_MODEL_RESTORED_KIND),
  model: z.string(),
  stepId: z.string(),
});
export type ChiefModelRestoredContent = z.infer<typeof chiefModelRestoredContentSchema>;

export const THREAD_REPORT_LINE_MAX = 200;

export const threadReportContentSchema = z.object({
  kind: z.literal(THREAD_REPORT_KIND),
  todoId: recordId,
  phase: z.enum(['done', 'failed', 'review', 'needs-you', 'working']),
  seqNum: z.number().int().positive(),
  title: z.string(),
  buildId: recordId.optional(),
  wakeStepId: recordId.optional(),
  verified: z.boolean().optional(),
  line: z.string().max(THREAD_REPORT_LINE_MAX).optional(),
  fromThreadId: recordId.optional(),
});
export type ThreadReportContent = z.infer<typeof threadReportContentSchema>;

export const DONE_ROW = UI_SHARED['message.done_row'].zh;

export const THREAD_MESSAGE_EXCERPT_MAX = 280;

export const threadMessageDeliverySchema = z.enum(['steer', 'new-turn', 'revision', 'restart']);
export type ThreadMessageDelivery = z.infer<typeof threadMessageDeliverySchema>;

export const threadMessageContentSchema = z.object({
  kind: z.literal(THREAD_MESSAGE_KIND),
  todoId: recordId,
  seqNum: z.number().int().positive(),
  title: z.string(),
  excerpt: z.string().max(THREAD_MESSAGE_EXCERPT_MAX),
  delivered: threadMessageDeliverySchema,
  conversationId: recordId,
  by: z.enum(['user', 'coordinator']).optional(),
});
export type ThreadMessageContent = z.infer<typeof threadMessageContentSchema>;

export const threadMessageBodySchema = z.object({
  content: z.string().trim().min(1).max(20_000),
  clientMessageId: z.string().min(1).max(200),
});
export type ThreadMessageBody = z.infer<typeof threadMessageBodySchema>;

export const threadMessageResultSchema = z.object({
  todoId: recordId,
  conversationId: recordId,
  delivered: threadMessageDeliverySchema,
});
export type ThreadMessageResult = z.infer<typeof threadMessageResultSchema>;

export const CHIEF_NOTICE_KIND = 'chief_notice';
export const PROVENANCE_MAX_LENGTH = 200;
export const provenanceSchema = z.string().min(1).max(PROVENANCE_MAX_LENGTH);

export const STALL_NOTICE_KIND = 'stall_notice';
export const STALL_NOTICE_REASONS = [
  'permission_wait_chief',
  'permission_wait_worker',
  'local_merge_stalled',
  'missing_tools_requeued',
  'missing_tools_requeued_missing',
  'missing_tools_terminal',
  'missing_tools_terminal_missing',
  'dead_turn_requeued',
  'dead_turn_requeued_missing',
  'quota_parked_chief',
  'quota_wait_no_fallback',
  'model_fallback_quota',
  'model_fallback_model_unavailable',
  'model_fallback_auth',
  'model_fallback_capacity',
  'model_fallback_provider_outage',
  'model_fallback_network',
  'route_switch_missing_key',
  'route_switch_provider_unavailable',
] as const;
export type StallNoticeReason = (typeof STALL_NOTICE_REASONS)[number];
export const stallNoticeSchema = z.object({
  kind: z.literal(STALL_NOTICE_KIND),
  reason: z.enum(STALL_NOTICE_REASONS),
  vars: z.record(z.string(), z.string()).optional(),
});
export type StallNotice = z.infer<typeof stallNoticeSchema>;
const reportRefSchema = z.strictObject({ todoId: recordId, buildId: recordId });
export const chiefNoticeContentSchema = z.object({
  kind: z.literal(CHIEF_NOTICE_KIND),
  message: z.string(),
  provenance: provenanceSchema,
  report: reportRefSchema.optional(),
  copy: z
    .object({
      key: z.string().min(1),
      vars: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  runtimeUpdate: z
    .object({
      task: z.string(),
      runtime: z.string().nullable(),
      current: z.string().nullable(),
      required: z.string(),
    })
    .optional(),
});
export type ChiefNoticeContent = z.infer<typeof chiefNoticeContentSchema>;

export const REPORT_ACK_KIND = 'report_ack';
export const reportAckContentSchema = z.object({
  kind: z.literal(REPORT_ACK_KIND),
  mode: z.literal('silent'),
  todoId: recordId,
  buildId: recordId,
});
export type ReportAckContent = z.infer<typeof reportAckContentSchema>;

export const RUNNER_OFFLINE_KIND = 'runner_offline';
export const runnerOfflineContentSchema = z.object({
  kind: z.literal(RUNNER_OFFLINE_KIND),
  machineId: recordId,
  machineName: z.string(),
  lastSeenAt: z.number(),
  offlineReason: machineOfflineReasonSchema.nullable().optional(),
  todos: z.array(
    z.object({
      id: recordId,
      seqNum: z.number().int(),
      title: z.string(),
      state: z.enum(['waiting', 'started', 'moved', 'gone']),
      // OAR sessions the server parked while the Runner is away.
      oarStatus: oarSessionStatusSchema.nullable().optional(),
    }),
  ),
  backAt: z.number().nullable(),
  recoveredAt: z.number().nullable(),
});
export type RunnerOfflineContent = z.infer<typeof runnerOfflineContentSchema>;

export const ASK_USER_QUESTION_KIND = 'ask_user_question';

export const ASK_USER_CARD_MAX_ATTACHMENTS = 8;

/** Files of a card with several questions each name their question; one file alone is for all of them. */
export function looseQuestionFilesRefusal(
  questionCount: number,
  looseFiles: number,
): string | null {
  if (questionCount < 2 || looseFiles < 2) return null;
  return 'This card has several questions and several files, and nothing says which file belongs to which question. Call ask_user again and put each file in the files or attachmentIds of its own question.';
}

export const askUserAttachmentSchema = z.object({
  attachmentId: z.string().min(1),
  key: z.string().min(1),
  label: z.string().min(1),
  ext: z.string().min(1),
  mimeType: z.string().min(1).optional(),
  seq: z.number().int().positive().optional(),
});
export type AskUserAttachment = z.infer<typeof askUserAttachmentSchema>;

export const askUserAttachmentIdsSchema = z
  .array(z.string().min(1))
  .max(ASK_USER_CARD_MAX_ATTACHMENTS);

export const askUserFilesSchema = z.array(z.string().min(1)).max(ASK_USER_CARD_MAX_ATTACHMENTS);

export const askUserQuestionSchema = z.object({
  header: z.string().min(1),
  question: z.string().min(1),
  options: z
    .array(
      z.object({
        label: z.string().min(1),
        description: z.string().optional(),
        recommended: z.boolean().optional(),
        decision: approvalDecisionSchema.optional(),
        action: z.enum(['revise']).optional(),
      }),
    )
    .max(8),
  multiSelect: z.boolean().optional(),
  command: z.string().optional(),
  files: askUserFilesSchema.optional(),
  attachmentIds: askUserAttachmentIdsSchema.optional(),
  attachments: z.array(askUserAttachmentSchema).max(ASK_USER_CARD_MAX_ATTACHMENTS).optional(),
});
export type AskUserQuestion = z.infer<typeof askUserQuestionSchema>;

const UNSAFE_OPTION_ACTION_EN =
  /\b(?:approve|send|email|mail|reply|forward|post|publish|tweet|submit|message|dm|notify|contact|delete|remove|drop\s+(?:table|database|db|collection|index|data)|purge|erase|destroy|overwrite|reset|revoke|pay|charge|purchase|buy|order|subscribe|spend|transfer|deploy|push(?:\s+(?:to|tag|branch|remote|changes|now|it))?|merge(?:\s+(?:pr|pull\s+request|branch|into|to|changes|now|it))?|release(?:\s+(?:v?\d|version|build|package|app|now|it))?|execute|grant|install|credentials?|secrets?|passwords?|tokens?|api\s*keys?)\b/i;
const UNSAFE_DESCRIPTION_ACTION_EN =
  /\b(?:send(?:ing)?\s+(?:this\s+|the\s+|an?\s+)?(?:email|mail|message|reply|dm)|outbound|external|publish|deploy|delete|purge|erase|destroy|overwrite|reset|revoke|pay|charge|purchase|transfer|install\s+packages|credentials?|secrets?|passwords?|tokens?|api\s*keys?)\b/i;
const UNSAFE_QUESTION_CONTEXT_EN =
  /\b(?:send(?:ing)?\s+(?:this\s+|the\s+|an?\s+)?(?:email|mail|message|reply|dm)|outbound|external|publish|deploy|push\s+(?:to|tag|branch)|delete|remove|purge|overwrite|reset|revoke|grant|pay|charge|purchase|order|subscribe|spend|transfer|install(?:ing)?\s+packages?|credentials?|secrets?|passwords?|tokens?|api\s*keys?|approve\s+(?:send|the\s+send))\b/i;
const AFFIRMATIVE_OPTION_EN =
  /^(?:yes(?:\b|,)|ok(?:ay)?\b|proceed\b|confirm\b|approve\b|allow(?:\s+once)?\b|go\s+ahead\b|do\s+it\b|continue\b|install\b)/i;

export function isUnsafeRecommendationOption(
  option: Pick<AskUserQuestion['options'][number], 'label' | 'description'>,
  context: Pick<AskUserQuestion, 'header' | 'question'>,
): boolean {
  const label = option.label.trim();
  const effectiveLabel = stripNegatedActions(label);
  const effectiveDescription = stripNegatedActions(option.description ?? '');
  if (
    UNSAFE_OPTION_ACTION_EN.test(effectiveLabel) ||
    UNSAFE_OPTION_ACTION_ZH.test(effectiveLabel) ||
    UNSAFE_DESCRIPTION_ACTION_EN.test(effectiveDescription) ||
    UNSAFE_DESCRIPTION_ACTION_ZH.test(effectiveDescription)
  ) {
    return true;
  }
  const prompt = `${context.header} ${context.question}`;
  const outwardQuestion =
    UNSAFE_QUESTION_CONTEXT_EN.test(prompt) || UNSAFE_QUESTION_CONTEXT_ZH.test(prompt);
  if (!outwardQuestion) return false;
  return AFFIRMATIVE_OPTION_EN.test(effectiveLabel) || AFFIRMATIVE_OPTION_ZH.test(effectiveLabel);
}

export function stripUnsafeRecommendations(
  questions: readonly AskUserQuestion[],
): AskUserQuestion[] {
  return questions.map((question) => ({
    ...question,
    options: question.options.map((option) => {
      if (option.recommended !== true || !isUnsafeRecommendationOption(option, question)) {
        return option;
      }
      const { recommended: _removed, ...rest } = option;
      return rest;
    }),
  }));
}

export function stripAllRecommendations(questions: readonly AskUserQuestion[]): AskUserQuestion[] {
  return questions.map((question) => ({
    ...question,
    options: question.options.map(({ recommended: _removed, ...rest }) => rest),
  }));
}

export interface SanitizeAskUserQuestionsOptions {
  resolveAttachment?: (ref: string) => string | null;
}

export function sanitizeAskUserQuestions(
  questions: readonly AskUserQuestion[],
  options?: SanitizeAskUserQuestionsOptions,
): AskUserQuestion[] {
  const cleanText = (value: string) =>
    options?.resolveAttachment
      ? normalizeQuestionAttachmentText(value, options.resolveAttachment)
      : stripAttachmentTokensForQuestion(value);
  return questions.map((question) => {
    const cleanedQuestion = cleanText(question.question);
    const fallbackQuestion =
      cleanedQuestion !== ''
        ? cleanedQuestion
        : renderAttachmentRefsToLabels(question.question).trim() || question.header;
    return {
      ...question,
      question: fallbackQuestion,
      options: question.options.map((option, index) => {
        const cleanedLabel =
          cleanText(option.label) ||
          renderAttachmentRefsToLabels(option.label).trim() ||
          `${question.header} #${index + 1}`;
        const cleanedDescription =
          option.description === undefined ? undefined : cleanText(option.description);
        const { description: _drop, ...rest } = option;
        return {
          ...rest,
          label: cleanedLabel,
          ...(cleanedDescription !== undefined && cleanedDescription !== ''
            ? { description: cleanedDescription }
            : {}),
        };
      }),
    };
  });
}

export const ASK_USER_ANSWER_MAX_ATTACHMENTS = 10;

export const askUserAnswerAttachmentTokenSchema = z.string().refine(
  (value) => {
    if (value.includes('\n') || value.includes('\r')) return false;
    const refs = parseAttachmentTokenLines(value);
    return refs.length === 1 && isImageAttachmentExt(refs[0]?.ext ?? '');
  },
  {
    message: 'attachment must be a single image attachment token',
  },
);

export const askUserAnswerSchema = z
  .object({
    header: z.string(),
    choices: z.array(z.string().min(1)).optional(),
    text: z.string().optional(),
    skipped: z.literal(true).optional(),
    attachments: z
      .array(askUserAnswerAttachmentTokenSchema)
      .max(ASK_USER_ANSWER_MAX_ATTACHMENTS)
      .optional(),
  })
  .refine(
    (a) => {
      if (a.skipped === true) {
        return (
          a.choices === undefined && a.text === undefined && (a.attachments?.length ?? 0) === 0
        );
      }
      return (
        !(a.choices !== undefined && a.text !== undefined) &&
        (a.choices !== undefined || a.text !== undefined || (a.attachments?.length ?? 0) > 0)
      );
    },
    {
      message:
        'answer carries skipped: true alone, or choices/text/attachments (not both choices and text)',
    },
  );
export type AskUserAnswer = z.infer<typeof askUserAnswerSchema>;

export function formatAskUserAnswerText(
  answer:
    | {
        readonly header?: string | undefined;
        readonly text?: string | undefined;
        readonly choices?: readonly string[] | undefined;
        readonly skipped?: true | undefined;
        readonly attachments?: readonly string[] | undefined;
      }
    | undefined,
  choiceSeparator = ', ',
): string {
  if (answer === undefined) return '';
  if (answer.skipped === true) return '(skipped)';
  const body = (answer.text ?? answer.choices?.join(choiceSeparator) ?? '').trim();
  const attachments = (answer.attachments ?? [])
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (attachments.length === 0) return body;
  return body === '' ? attachments.join('\n') : `${body}\n${attachments.join('\n')}`;
}

export const ANSWER_DELIVERY_VIAS = ['poll', 'steer', 'session-start'] as const;
export const answerDeliveryViaSchema = z.enum(ANSWER_DELIVERY_VIAS);
export type AnswerDeliveryVia = z.infer<typeof answerDeliveryViaSchema>;

export const ASK_USER_CANCEL_KINDS = [
  'skipped',
  'superseded_by_message',
  'superseded_by_discussion',
  'task_ended',
  'turn_ended',
  'replaced',
] as const;
export const askUserCancelKindSchema = z.enum(ASK_USER_CANCEL_KINDS);
export type AskUserCancelKind = z.infer<typeof askUserCancelKindSchema>;

// The Chinese reasons are in rows that earlier versions stored without a cancelKind.
const CANCEL_KIND_BY_REASON: ReadonlyMap<string, AskUserCancelKind> = new Map([
  [AGENT_ASK_CLOSED_BY_MESSAGE_REASON, 'superseded_by_message'],
  [OAR_TASK_ENDED_REASON, 'task_ended'],
  [AGENT_TURN_END_REASON, 'turn_ended'],
  [
    '用户没有在卡片上回答，而是直接发了一条新消息，这张问题卡已关闭。按那条消息做；那条消息若不在你这一轮的输入里，就简短收尾结束本轮，它会作为下一轮开始。只有仍然需要这个答案时才再问一次。',
    'superseded_by_message',
  ],
  ['任务已结束', 'task_ended'],
  ['回合已结束', 'turn_ended'],
]);

export function resolveAskUserCancelKind(item: {
  cancelKind?: AskUserCancelKind | undefined;
  cancelReason?: string | undefined;
}): AskUserCancelKind {
  if (item.cancelKind !== undefined) return item.cancelKind;
  return CANCEL_KIND_BY_REASON.get(item.cancelReason ?? '') ?? 'skipped';
}

export const mergeConfirmationSchema = z.object({
  sessionId: z.string().min(1),
  headSha: z.string().min(1),
  option: z.string().min(1),
  reviseOption: z.string().min(1).optional(),
  shipId: z.string().min(1).optional(),
});
export type MergeConfirmation = z.infer<typeof mergeConfirmationSchema>;

export const askUserOriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('coordinator') }),
  z.object({
    kind: z.literal('worker'),
    todoId: z.string().min(1),
    title: z.string().min(1),
  }),
]);
export type AskUserOrigin = z.infer<typeof askUserOriginSchema>;

export const askUserQuestionContentSchema = z.object({
  kind: z.literal(ASK_USER_QUESTION_KIND),
  requestId: z.string().min(1),
  status: z.enum(['pending', 'answered', 'cancelled']),
  questions: z.array(askUserQuestionSchema).min(1).max(4),
  answers: z.array(askUserAnswerSchema).nullable(),
  cancelKind: askUserCancelKindSchema.optional(),
  cancelReason: z.string().optional(),
  supersededByMessage: z.string().optional(),
  parkedAt: z.number().int().optional(),
  deferredAt: z.number().int().optional(),
  provenance: provenanceSchema.optional(),
  answeredAt: z.number().int().optional(),
  answeredBy: z.enum(['person', 'coordinator']).optional(),
  deliveredAt: z.number().int().nullable().optional(),
  deliveredVia: answerDeliveryViaSchema.optional(),
  deliveredStepId: z.string().optional(),
  askedFor: z.array(z.string().min(1)).optional(),
  merge: mergeConfirmationSchema.optional(),
  attachments: z.array(askUserAttachmentSchema).max(ASK_USER_CARD_MAX_ATTACHMENTS).optional(),
  todoId: z.string().min(1).optional(),
  origin: askUserOriginSchema.optional(),
  forwardedFrom: z
    .object({
      todoId: z.string().min(1),
      buildId: z.string().min(1),
      requestId: z.string().min(1),
    })
    .optional(),
});
export type AskUserQuestionContent = z.infer<typeof askUserQuestionContentSchema>;

export function askUserAnswersText(
  content: Pick<AskUserQuestionContent, 'questions'>,
  answers: readonly AskUserAnswer[],
): string {
  const lines = answers.map((answer) => formatAskUserAnswerText(answer));
  if (content.questions.length === 1) return lines[0] ?? '';
  return content.questions
    .map((question, i) => {
      const line = lines[i] ?? '';
      const separator = line.startsWith('![') ? '\n' : ' ';
      return `${question.header}:${separator}${line}`;
    })
    .join('\n');
}

export const askUserAnswerBodySchema = z.object({
  answers: z.array(askUserAnswerSchema).min(1),
});
export type AskUserAnswerBody = z.infer<typeof askUserAnswerBodySchema>;

export const ASK_REQUEST_ID_PATTERN = /^ask-[0-9a-f][0-9a-f-]{7,63}$/;
export const machineAskBodySchema = z.object({
  requestId: z.string().regex(ASK_REQUEST_ID_PATTERN),
  questions: z.array(askUserQuestionSchema).min(1).max(4),
  attachmentIds: askUserAttachmentIdsSchema.optional(),
});
export type MachineAskBody = z.infer<typeof machineAskBodySchema>;

export const machineAskResponseSchema = z.object({
  status: z.enum(['pending', 'answered', 'cancelled']),
  requestId: z.string(),
  answers: z.array(askUserAnswerSchema).nullable(),
  reason: z.string().nullable(),
});
export type MachineAskResponse = z.infer<typeof machineAskResponseSchema>;

export function buildReworkReuseNote(input: { prNumber: number | null }): string {
  const pr =
    input.prNumber !== null
      ? fill(UI_SHARED['message.rework_reuse_pr'].zh, { n: input.prNumber })
      : '';
  return fill(UI_SHARED['message.rework_reuse_note'].zh, { pr });
}

export function buildReworkNewBranchNote(input: {
  prNumber: number | null;
  prUrl: string | null;
  branch: string;
  outcome: 'merged' | 'closed';
}): string {
  const pr = input.prNumber !== null ? `#${input.prNumber}` : (input.prUrl ?? '');
  const tail =
    input.outcome === 'merged'
      ? UI_SHARED['message.rework_new_branch_merged'].zh
      : UI_SHARED['message.rework_new_branch_closed'].zh;
  return fill(UI_SHARED['message.rework_new_branch_note'].zh, {
    pr,
    tail,
    branch: input.branch,
  });
}

export function buildSecondPrWarningNote(input: {
  prNumber: number;
  mergedPrNumber: number;
  mergedPrUrl: string | null;
}): string {
  const url =
    input.mergedPrUrl !== null
      ? fill(UI_SHARED['message.pr_url'].zh, { url: input.mergedPrUrl })
      : '';
  return fill(UI_SHARED['message.second_pr_warning'].zh, {
    n: input.prNumber,
    merged: input.mergedPrNumber,
    url,
  });
}

export function projectRenamedNote(input: { from: string; to: string }): string {
  return fill(UI_SHARED['message.project_renamed'].zh, { from: input.from, to: input.to });
}

export function projectGithubRepoRetargetedNote(input: { from: string; to: string }): string {
  return fill(UI_SHARED['message.project_repo_retargeted'].zh, {
    from: input.from,
    to: input.to,
  });
}

export function projectConvertedNote(input: { githubRepo: string }): string {
  return fill(UI_SHARED['message.project_converted'].zh, { githubRepo: input.githubRepo });
}

export function projectLocalConvertedNote(): string {
  return UI_SHARED['message.project_converted_local'].zh;
}

export const CHIEF_MESSAGES_PAGE_LIMIT = 100;

export const conversationMessagesQuerySchema = z.object({
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(CHIEF_MESSAGES_PAGE_LIMIT),
});
export type ConversationMessagesQuery = z.infer<typeof conversationMessagesQuerySchema>;

export const conversationMessagesResponseSchema = z.object({
  messages: z.array(transcriptRowSchema),
  chips: z.unknown(),
  historyEpoch: z.number().int(),
  queuedMessages: z
    .array(
      z.object({
        id: recordId,
        content: z.string(),
        createdAt: epochMs,
        error: z.string().nullable().optional(),
        clientMessageId: z.string().nullish(),
      }),
    )
    .optional(),
  activeActivity: stepActivitySchema.nullable().optional(),
  activeRun: activeRunSchema,
  holdingUpdates: holdingUpdatesStateSchema.nullable().optional(),
  nextCursor: z.unknown(),
});
export type ConversationMessagesResponse = z.infer<typeof conversationMessagesResponseSchema>;

export const STOP_MESSAGE = UI_SHARED['message.stopped'].zh;

export const buildSteerBodySchema = z
  .object({
    content: z.string().trim().min(1),
    mode: z.literal('queue').optional(),
    deliverAfterStop: z.boolean().optional(),
    cancelQueued: z.boolean().optional(),
    editQueued: z.boolean().optional(),
    queuedMessageId: recordId.optional(),
    clientMessageId: z.string().min(1).max(200).optional(),
  })
  .refine((body) => body.queuedMessageId !== undefined || body.clientMessageId !== undefined, {
    message: 'Required',
    path: ['clientMessageId'],
  });
export type BuildSteerBody = z.infer<typeof buildSteerBodySchema>;

export const buildStopBodySchema = z.object({ discard: z.boolean() });
export type BuildStopBody = z.infer<typeof buildStopBodySchema>;
