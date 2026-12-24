import { z } from 'zod';
import { workspaceFileInstanceSchema } from './workspace-file.js';

export const TEST_MERGE_MAX_FILES = 200;
export const TEST_MERGE_MAX_COMMITS = 20;

const gitRefName = z
  .string()
  .min(1)
  .max(256)
  .regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const filePaths = z.array(z.string().min(1).max(1024)).max(TEST_MERGE_MAX_FILES);

export const workspaceTestMergeSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('origin') }),
  z.strictObject({ kind: z.literal('local'), path: z.string().min(1).max(4096) }),
]);
export type WorkspaceTestMergeSource = z.infer<typeof workspaceTestMergeSourceSchema>;

export const workspaceTestMergeEventSchema = z.strictObject({
  type: z.literal('workspace.test_merge'),
  requestId: z.uuid(),
  workspace: workspaceFileInstanceSchema,
  baseBranch: gitRefName,
  source: workspaceTestMergeSourceSchema,
});
export type WorkspaceTestMergeEvent = z.infer<typeof workspaceTestMergeEventSchema>;

export const workspaceTestMergeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('clean'), baseSha: sha }),
  z.strictObject({ status: z.literal('contained'), baseSha: sha }),
  z.strictObject({
    status: z.literal('conflict'),
    baseSha: sha,
    files: filePaths.min(1),
    mainFiles: filePaths,
    mainCommits: z.array(z.string().min(1).max(300)).max(TEST_MERGE_MAX_COMMITS),
  }),
  z.strictObject({
    status: z.enum(['gone', 'unavailable']),
    detail: z.string().max(500).optional(),
  }),
]);
export type WorkspaceTestMergeResult = z.infer<typeof workspaceTestMergeResultSchema>;

export const machineWorkspaceTestMergeReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: workspaceTestMergeResultSchema,
});
export type MachineWorkspaceTestMergeReply = z.infer<typeof machineWorkspaceTestMergeReplySchema>;
