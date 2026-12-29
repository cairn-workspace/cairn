import { z } from 'zod';

export const DEFAULT_GIT_BRANCH_PREFIX = 'cairn';
export const DEFAULT_GIT_AUTO_FIX_NEW_PRS = true;
export const DEFAULT_GIT_AUTO_ARCHIVE_MERGED = false;

export const gitSettingsSchema = z.object({
  branchPrefix: z.string().min(1).max(128),
  autoFixNewPrs: z.boolean(),
  autoArchiveMerged: z.boolean(),
});
export type GitSettings = z.infer<typeof gitSettingsSchema>;

export function branchPrefixProblem(raw: string): string | null {
  const prefix = raw.trim();
  if (!prefix) return 'Branch prefix cannot be empty';
  if (prefix.length > 128) return 'Branch prefix is too long';
  if (!/^[A-Za-z0-9._/-]+$/.test(prefix)) {
    return 'Branch prefix may only contain letters, numbers, and . _ - /';
  }
  const bad = prefix
    .split('/')
    .some((part) => !part || /^[.-]/.test(part) || part.endsWith('.') || part.endsWith('.lock'));
  return bad || prefix.includes('..') ? 'Git does not accept this branch prefix' : null;
}

export const patchGitSettingsBodySchema = z.strictObject({
  branchPrefix: z
    .string()
    .transform((value) => value.trim())
    .superRefine((value, ctx) => {
      const problem = branchPrefixProblem(value);
      if (problem !== null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      }
    })
    .optional(),
  autoFixNewPrs: z.boolean().optional(),
  autoArchiveMerged: z.boolean().optional(),
});
export type PatchGitSettingsBody = z.infer<typeof patchGitSettingsBodySchema>;

export function taskBranchForSession(sessionId: string, prefix?: string | null): string {
  const clean = prefix?.trim();
  const resolved = clean && branchPrefixProblem(clean) === null ? clean : DEFAULT_GIT_BRANCH_PREFIX;
  return `${resolved}/task-${sessionId}`;
}

export function taskBranchPrefixOf(branch: string): string | null {
  const idx = branch.lastIndexOf('/task-');
  if (idx <= 0 || idx + '/task-'.length >= branch.length) return null;
  const prefix = branch.slice(0, idx);
  return branchPrefixProblem(prefix) === null ? `${prefix}/task-` : null;
}

export function isTaskBranchName(branch: string): boolean {
  return taskBranchPrefixOf(branch) !== null;
}
