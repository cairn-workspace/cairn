import { z } from 'zod';
import { type EvidenceStore, evidenceStoreSchema } from '../protocol/project.js';
import type { DocumentDiffFile } from './document-diff.js';

export const verifyEvidenceSchema = z.object({
  path: z.string().min(1),
  note: z.string().optional(),
  item: z.coerce.number().int().min(1).optional(),
});
export type VerifyEvidence = z.infer<typeof verifyEvidenceSchema>;

export const verifyVerdictSchema = z.object({
  passed: z.boolean(),
  conclusion: z.string(),
  evidence: z.array(verifyEvidenceSchema).default([]),
});
export type VerifyVerdict = z.infer<typeof verifyVerdictSchema>;

export const verifyPromptMetaSchema = z.object({
  kind: z.literal('verify'),
  expectedHeadSha: z.string().optional(),
  evidence: evidenceStoreSchema.optional(),
  evidenceDirectory: z.string().optional(),
});
export type VerifyPromptMeta = z.infer<typeof verifyPromptMetaSchema>;

export function parseVerifyPromptMeta(prompt: string | null): VerifyPromptMeta | null {
  if (prompt === null) return null;
  const newline = prompt.indexOf('\n');
  const head = (newline === -1 ? prompt : prompt.slice(0, newline)).trim();
  if (!head.startsWith('{')) return null;
  try {
    const parsed = verifyPromptMetaSchema.safeParse(JSON.parse(head));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function buildVerifyStepPrompt(args: {
  ticketRef: string;
  taskText: string;
  planText: string;
  verificationItems?: readonly string[];
  pr: { number: number; url: string | null } | null;
  changes?: readonly DocumentDiffFile[];
  expectedHeadSha?: string;
  evidenceStore?: EvidenceStore;
}): string {
  const attachments = args.evidenceStore === 'attachments';
  const evidenceDirectory = attachments
    ? `.cairn-verify/${args.ticketRef}/`
    : `docs/verify/${args.ticketRef}/`;
  const prSection = attachments
    ? [
        '## 本轮交付',
        args.pr !== null
          ? `Verify PR #${args.pr.number}${args.pr.url !== null ? ` (${args.pr.url})` : ''}. Cairn publishes the verdict; do not edit the PR or post a comment yourself.`
          : 'No GitHub PR is attached. Upload the evidence to this task with attach_file.',
      ].join('\n')
    : args.pr !== null
      ? [
          '## 本轮交付',
          `PR #${args.pr.number}${args.pr.url !== null ? `（${args.pr.url}）` : ''}——验证产物回贴它的 body（gh pr edit，机器 gh 凭据），证据目录随分支提交推送。`,
        ].join('\n')
      : [
          '## 本轮交付',
          '本任务无 GitHub PR（非 github 形态交付）——证据只落 docs/verify/ 并随会话分支提交，PR body 回贴段跳过。',
        ].join('\n');
  const changesSection =
    args.changes !== undefined && args.changes.length > 0
      ? [
          '',
          '## 变更概览',
          `${args.changes.length} 个文件（${args.changes.map((f) => f.path).join('、')}）——完整 diff 在工作区自查。`,
        ].join('\n')
      : '';
  const items = args.verificationItems ?? [];
  const checklistSection =
    items.length > 0
      ? [
          '',
          '## 验证清单',
          '方案的 Verification 清单如下。逐项执行并出判定：evidence 里每一项至少一条证据，用 item 字段写清单序号；清单里有项没有证据，本步按未通过记。',
          ...items.map((it, i) => `${i + 1}. ${it}`),
        ]
      : [];
  const sections = [
    ...(args.expectedHeadSha !== undefined
      ? [
          JSON.stringify({
            kind: 'verify',
            expectedHeadSha: args.expectedHeadSha,
            ...(attachments ? { evidence: 'attachments', evidenceDirectory } : {}),
          }),
        ]
      : attachments
        ? [JSON.stringify({ kind: 'verify', evidence: 'attachments', evidenceDirectory })]
        : []),
    attachments
      ? `Verify this round's delivery of the task below. **Verify step**: the code is read-only. Write evidence only under ${evidenceDirectory}, run the real stack and verify the key paths, then upload every evidence file with attach_file before your final verdict. Files must be at most 10 MiB; recordings must be real .gif files of at most 5 MiB. Do not commit, push, change repository files or edit the PR. The daemon discards all worktree changes after this step.`
      : `Verify this round's delivery of the task below. **Verify step**: the code is read-only — do not modify the deliverables and do not change any file outside docs/verify/${args.ticketRef}/. Bring up the real stack on the session branch and run e2e / key paths, land the evidence (screenshots, API JSON, database rows, log excerpts) in docs/verify/${args.ticketRef}/, paste it back into the PR body, and end with a verdict per the contract below. Only the evidence directory is writable: evidence files go through git add / commit / push as usual.`,
    '',
    '## 输出契约',
    '本步以单一 JSON 对象结尾输出 verdict —— 你的最后一条消息内容必须是下列',
    '形式的合法 JSON（可前置解释性段落，但最后一段必须且仅能是这段 JSON）：',
    '```json',
    JSON.stringify(
      {
        passed: true,
        conclusion: '<一句话：跑通了什么、对账结果>',
        evidence: [
          {
            path: attachments
              ? `${evidenceDirectory}<evidence-file>`
              : 'docs/verify/1250/<证据文件>',
            note: '<可选：这份证据证明了什么>',
            ...(items.length > 0 ? { item: 1 } : {}),
          },
        ],
      },
      null,
      2,
    ),
    '```',
    attachments
      ? 'Report passed truthfully. If verification or any attach_file upload fails, report passed: false and explain the failure in conclusion. Every evidence.path must name a file you actually uploaded; preserve its checklist item number.'
      : '注意：passed 如实报——验证发现缺陷时传 false 并在 conclusion 写明，这是有效结论不是本步失败；evidence.path 必须是仓内真实落盘的路径。',
    '',
    '## 待验证任务',
    args.taskText,
    ...(args.planText !== '' ? ['', '## 方案', args.planText] : []),
    ...checklistSection,
    '',
    prSection,
    changesSection,
  ];
  return sections.join('\n');
}
