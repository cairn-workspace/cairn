import { z } from 'zod';
import { epochMs, recordId } from './common.js';

export const TODO_BOARD_SENDER_KINDS = ['chief', 'author', 'verifier', 'owner', 'monitor'] as const;
export const todoBoardSenderKindSchema = z.enum(TODO_BOARD_SENDER_KINDS);
export type TodoBoardSenderKind = z.infer<typeof todoBoardSenderKindSchema>;

export const TODO_BOARD_STATUS_TAGS = ['ready', 'bounce', 'done', 'note'] as const;
export const todoBoardStatusTagSchema = z.enum(TODO_BOARD_STATUS_TAGS);
export type TodoBoardStatusTag = z.infer<typeof todoBoardStatusTagSchema>;

export const TODO_SWARM_TIERS = ['L1', 'L2', 'L3'] as const;
export const todoSwarmTierSchema = z.enum(TODO_SWARM_TIERS);
export type TodoSwarmTier = z.infer<typeof todoSwarmTierSchema>;

export const TODO_SWARM_STAGES = [
  'authoring',
  'verifying',
  'bounced',
  'approved',
  'escalated',
] as const;
export const todoSwarmStageSchema = z.enum(TODO_SWARM_STAGES);
export type TodoSwarmStage = z.infer<typeof todoSwarmStageSchema>;

export const TODO_BOARD_MEMBER_ROLES = ['author', 'verifier', 'chief', 'monitor'] as const;
export const todoBoardMemberRoleSchema = z.enum(TODO_BOARD_MEMBER_ROLES);
export type TodoBoardMemberRole = z.infer<typeof todoBoardMemberRoleSchema>;

export const TODO_BOARD_MEMBER_STATES = ['working', 'sleeping', 'done', 'failed'] as const;
export const todoBoardMemberStateSchema = z.enum(TODO_BOARD_MEMBER_STATES);
export type TodoBoardMemberState = z.infer<typeof todoBoardMemberStateSchema>;

export const DEFAULT_MAX_SWARM_BOUNCE_ROUNDS = 3;

export const PEER_SWARM_AUTHOR_SYSTEM_NOTE = [
  '## Peer Swarm Board (`board_read` / `board_post`)',
  'This task uses a closed-loop peer verification board with an independent read-only `@verifier`:',
  '- When you finish implementing and locally verifying your changes, call `board_post` with `mentions: ["verifier"]`, `statusTag: "ready"`, a concise summary of what changed and what tests/checks you ran, and any `attachmentIds` from `attach_file`, then end your turn.',
  '- If `@verifier` posts `[bounce]` feedback, call `board_read` if needed, fix every reported defect in your worktree, re-run checks, and post `@verifier` with `statusTag: "ready"` again.',
].join('\n');

export const PEER_SWARM_VERIFIER_SYSTEM_NOTE = [
  '## Physical Read-Only Verifier Role (`session.kind = "verifier"`)',
  'You are the independent read-only verifier for this task:',
  '- Your workspace is a detached read-only checkout of the author branch, and file-mutation / helper-spawn tools are physically disabled. Never attempt to edit, commit, or push business files.',
  '- Inspect the author handoff via `board_read`, examine `git diff` and changed files, inspect any screenshot/deliverable attachments via `attachment`, and run focused read-only verification checks/tests.',
  '- If you find any defect, regression, missing requirement, or broken visual/test check, call `board_post` with `mentions: ["author"]`, `statusTag: "bounce"`, and concrete actionable feedback, then end your turn.',
  '- Only when all checks pass cleanly, call `board_post` with `mentions: ["chief"]`, `statusTag: "done"`, a concise verified summary, and any verification screenshot `attachmentIds`, then end your turn.',
].join('\n');

export const VERIFIER_DISALLOWED_TOOLS = [
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'replace_in_file',
  'str_replace_editor',
  'call_helper',
  'send_helper',
  'merge_helper',
  'stop_helper',
] as const;

export const todoBoardAttachmentSchema = z.object({
  id: recordId,
  fileName: z.string(),
  mimeType: z.string().nullable().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  storageKey: z.string().optional(),
});
export type TodoBoardAttachment = z.infer<typeof todoBoardAttachmentSchema>;

export const todoBoardMemberSchema = z.object({
  name: z.string(),
  role: todoBoardMemberRoleSchema,
  state: todoBoardMemberStateSchema,
  sessionId: recordId.nullable().optional(),
  runtime: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  readOnly: z.boolean().optional(),
});
export type TodoBoardMember = z.infer<typeof todoBoardMemberSchema>;

export const todoSwarmSummarySchema = z.object({
  stage: todoSwarmStageSchema,
  tier: todoSwarmTierSchema.optional(),
  messageCount: z.number().int().min(0),
  bounceRound: z.number().int().min(0),
  maxBounceRounds: z.number().int().positive().optional(),
  lastSeq: z.number().int().min(0),
  lastActivityAt: epochMs.optional(),
  verifierSessionId: recordId.nullable().optional(),
  members: z.array(todoBoardMemberSchema).optional(),
});
export type TodoSwarmSummary = z.infer<typeof todoSwarmSummarySchema>;

export const todoBoardMessageSchema = z.object({
  id: recordId,
  seq: z.number().int().positive(),
  todoId: recordId,
  senderKind: todoBoardSenderKindSchema,
  senderName: z.string(),
  sessionId: recordId.nullable(),
  mentions: z.array(z.string()),
  statusTag: todoBoardStatusTagSchema,
  body: z.string(),
  attachmentIds: z.array(recordId),
  attachments: z.array(todoBoardAttachmentSchema).optional(),
  createdAt: epochMs,
});
export type TodoBoardMessage = z.infer<typeof todoBoardMessageSchema>;

export const todoBoardQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type TodoBoardQuery = z.input<typeof todoBoardQuerySchema>;

export const postTodoBoardMessageBodySchema = z.object({
  body: z.string().min(1).max(32_000),
  mentions: z.array(z.string().min(1).max(64)).max(16).optional(),
  statusTag: todoBoardStatusTagSchema.optional(),
  attachmentIds: z.array(recordId).max(32).optional(),
  clientMessageId: z.string().min(1).max(200).optional(),
});
export type PostTodoBoardMessageBody = z.infer<typeof postTodoBoardMessageBodySchema>;

export const todoBoardResponseSchema = z.object({
  todoId: recordId,
  head: z.number().int().min(0),
  summary: todoSwarmSummarySchema.nullable(),
  members: z.array(todoBoardMemberSchema),
  messages: z.array(todoBoardMessageSchema),
});
export type TodoBoardResponse = z.infer<typeof todoBoardResponseSchema>;

export const postTodoBoardMessageResponseSchema = z.object({
  message: todoBoardMessageSchema,
  head: z.number().int().positive(),
  summary: todoSwarmSummarySchema,
  members: z.array(todoBoardMemberSchema),
});
export type PostTodoBoardMessageResponse = z.infer<typeof postTodoBoardMessageResponseSchema>;

export const todoBoardStreamEventSchema = z.object({
  type: z.literal('todo.board'),
  teamId: recordId,
  todoId: recordId,
  message: todoBoardMessageSchema,
  head: z.number().int().positive(),
  summary: todoSwarmSummarySchema,
  members: z.array(todoBoardMemberSchema).optional(),
});
export type TodoBoardStreamEvent = z.infer<typeof todoBoardStreamEventSchema>;

const BOARD_MENTION_RE = /(?:^|[^A-Za-z0-9_])@([A-Za-z][A-Za-z0-9_-]{0,31})/g;

export function normalizeBoardMentionHandle(raw: string): string | null {
  const clean = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(clean)) return null;
  return clean;
}

export function extractBoardMentions(body: string, explicit?: readonly string[]): string[] {
  const seen = new Set<string>();
  if (explicit !== undefined) {
    for (const raw of explicit) {
      const normalized = normalizeBoardMentionHandle(raw);
      if (normalized !== null) seen.add(normalized);
    }
  }
  for (const match of body.matchAll(BOARD_MENTION_RE)) {
    const captured = match[1];
    if (captured !== undefined) {
      const normalized = normalizeBoardMentionHandle(captured);
      if (normalized !== null) seen.add(normalized);
    }
  }
  return [...seen];
}

const UI_SWARM_SIGNAL_RE =
  /(?:\b(?:ui|ux|css|tsx|jsx|tailwind|drawer|modal|dialog|popover|sidebar|layout|responsive|mobile|390px|1440px|light\/dark|dark\s+mode|button|component|viewport|screenshot)\b|界面|样式|布局|前端|组件|弹窗|抽屉|暗色|深色|浅色|移动端|截图)/i;

const L3_SWARM_SIGNAL_RE =
  /(?:\b(?:migration|drizzle|schema|architecture|cross-machine|multi-agent|end-to-end|e2e|protocol|scheduler|refactor\s+across)\b|架构|迁移|跨机|端到端|全链路)/i;

const L2_SWARM_SIGNAL_RE =
  /(?:\b(?:feature|endpoint|route|service|panel|drawer|integration|workflow|implement)\b|新增|功能|接口|服务|面板|联调)/i;

export function isUiSwarmTask(input: { title?: string; spec?: string }): boolean {
  const combined = `${input.title ?? ''}\n${input.spec ?? ''}`;
  return UI_SWARM_SIGNAL_RE.test(combined);
}

export function classifyTodoSwarmTier(input: {
  output?: string | null;
  hasRepoWorkspace: boolean;
  title?: string;
  spec?: string;
}): TodoSwarmTier | null {
  const output = input.output ?? 'code';
  if (!input.hasRepoWorkspace && output !== 'code') {
    return null;
  }
  const combined = `${input.title ?? ''}\n${input.spec ?? ''}`;
  if (L3_SWARM_SIGNAL_RE.test(combined) && (isUiSwarmTask(input) || combined.length > 360)) {
    return 'L3';
  }
  if (
    L3_SWARM_SIGNAL_RE.test(combined) ||
    L2_SWARM_SIGNAL_RE.test(combined) ||
    isUiSwarmTask(input)
  ) {
    return 'L2';
  }
  return 'L1';
}
