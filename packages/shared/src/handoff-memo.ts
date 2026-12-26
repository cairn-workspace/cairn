import { z } from 'zod';

export const HANDOFF_MEMO_ROW_KIND = 'handoff_memo' as const;

export const handoffOpenTodoSchema = z.object({
  id: z.string().min(1),
  seqNum: z.number().int().nonnegative(),
  title: z.string().min(1),
  phase: z.string().min(1),
  projectId: z.string().min(1).nullable(),
});
export type HandoffOpenTodo = z.infer<typeof handoffOpenTodoSchema>;

export const handoffMemoSchema = z.object({
  version: z.literal(1),
  sourceThreadId: z.string().min(1),
  sourceThreadTitle: z.string().min(1),
  sourceThreadHref: z.string().min(1),
  teamId: z.string().min(1),
  projectId: z.string().nullable(),
  goal: z.string().min(1),
  decisions: z.array(z.string()),
  keyFiles: z.array(z.string()),
  openTodos: z.array(handoffOpenTodoSchema),
  verificationStatus: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});
export type HandoffMemo = z.infer<typeof handoffMemoSchema>;

export const handoffMemoContentSchema = z.object({
  kind: z.literal(HANDOFF_MEMO_ROW_KIND),
  memo: handoffMemoSchema,
  markdown: z.string().min(1),
});
export type HandoffMemoContent = z.infer<typeof handoffMemoContentSchema>;

export const chiefHandoffBodySchema = z.object({
  focus: z.string().max(1000).nullish(),
  projectId: z.string().min(1).max(200).nullish(),
  clientMessageId: z.string().min(1).max(200).optional(),
  tz: z.string().min(1).max(64).optional(),
});
export type ChiefHandoffBody = z.infer<typeof chiefHandoffBodySchema>;

export interface ParsedHandoffCommand {
  readonly isHandoff: true;
  readonly focus: string | null;
}

const HANDOFF_COMMAND_RE = /^\/handoff(?:\s+([\s\S]*))?$/i;

export function parseHandoffCommand(content: string): ParsedHandoffCommand | null {
  const trimmed = content.trim();
  const match = HANDOFF_COMMAND_RE.exec(trimmed);
  if (match === null) return null;
  const rawFocus = (match[1] ?? '').trim();
  return {
    isHandoff: true,
    focus: rawFocus.length > 0 ? rawFocus : null,
  };
}

function escapeLinkLabel(label: string): string {
  return label
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/[[\]]/g, '\\$&')
    .trim();
}

export function formatHandoffMemoMarkdown(memo: HandoffMemo): string {
  const sourceLabel = escapeLinkLabel(memo.sourceThreadTitle) || memo.sourceThreadId;
  const lines: string[] = [
    `# Handoff Memo`,
    `Source thread: [${sourceLabel}](${memo.sourceThreadHref})`,
    '',
    '## Goal',
    memo.goal.trim(),
    '',
    '## Decisions',
  ];

  if (memo.decisions.length === 0) {
    lines.push('- None recorded.');
  } else {
    for (const decision of memo.decisions) {
      lines.push(`- ${decision}`);
    }
  }

  lines.push('', '## Key Files');
  if (memo.keyFiles.length === 0) {
    lines.push('- None referenced.');
  } else {
    for (const file of memo.keyFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  lines.push('', '## Open Todos');
  if (memo.openTodos.length === 0) {
    lines.push('- None open.');
  } else {
    for (const item of memo.openTodos) {
      const label = escapeLinkLabel(item.title) || item.id;
      lines.push(`- [${label}](todo:${item.id}) (#${item.seqNum}, ${item.phase})`);
    }
  }

  lines.push('', '## Verification Status', memo.verificationStatus.trim());
  return lines.join('\n');
}
