import {
  type BoundGitCredentials,
  type CommitIdentity,
  type GitReceipt,
  gitReceiptSchema,
  type ProjectLandingMode,
  type StreamAppendRequest,
  type StreamRecordInput,
} from '@cairn/shared';
import { MachineApiError } from './machine-client.js';
import { buildWorkspaceGitReceipt } from './oar-git-receipt/build-receipt.js';
import {
  type ActiveWorkspaceShipContext,
  customShipDetail,
  processAlive,
  settleCustomShipOutcome,
} from './oar-git-receipt/custom-ship.js';
import { errorDetail, receiptOf } from './oar-git-receipt/remote-git.js';
import {
  isWorktreeClean,
  LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
  listRemoteHeadRefs,
} from './oar-git-receipt/remote-landing.js';
import type { WorkspaceManager } from './workspace.js';

export type { ActiveWorkspaceShipContext };
export {
  customShipDetail,
  isWorktreeClean,
  LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
  listRemoteHeadRefs,
  processAlive,
  settleCustomShipOutcome,
};

export async function workspaceGitReceipt(input: {
  cwd: string;
  branch: string;
  baseBranch: string;
  projectId?: string | undefined;
  localPath?: string | undefined;
  landingMode?: ProjectLandingMode | undefined;
  sessionId: string;
  prompt: string;
  taskTitle?: string | undefined;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
  ship?: ActiveWorkspaceShipContext | undefined;
  credentials?: BoundGitCredentials | null | undefined;
  refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
}): Promise<GitReceipt> {
  try {
    return await buildWorkspaceGitReceipt(input);
  } catch (error) {
    return receiptOf({
      branch: input.branch,
      headSha: null,
      ahead: 0,
      files: [],
      pushed: false,
      reason: 'receipt_failed',
      detail: errorDetail(error),
    });
  }
}

export function repoMissingGitReceipt(input: { branch: string; detail: string }): GitReceipt {
  return gitReceiptSchema.parse({
    branch: input.branch,
    headSha: null,
    ahead: 0,
    files: [],
    pushed: false,
    reason: 'repo_missing',
    detail: input.detail.slice(0, 1000),
  });
}

function sequenceFields(error: unknown): { reason?: string; expectedSeq?: number } | null {
  if (!(error instanceof MachineApiError) || error.status !== 409) return null;
  try {
    const body: unknown = JSON.parse(error.body);
    if (typeof body !== 'object' || body === null) return null;
    const fields = body as { reason?: string; code?: string; expectedSeq?: number };
    const kind = fields.reason ?? fields.code;

    if (kind !== 'stream_sequence_gap' && kind !== 'stream_sequence_conflict') return null;
    return fields;
  } catch {
    return /stream_sequence_gap/.test(error.body)
      ? {}
      : /stream_sequence_conflict/.test(error.body)
        ? { reason: 'stream_sequence_conflict' }
        : null;
  }
}

export async function appendAtNextOarSeq(
  append: (input: StreamAppendRequest) => Promise<unknown>,
  input: { sessionId: string; runEpoch: number; record: Omit<StreamRecordInput, 'oarSeq'> },
): Promise<void> {
  const attempt = (oarSeq: number) =>
    append({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      records: [{ ...input.record, oarSeq }],
    });
  let oarSeq = 0;
  for (let tries = 0; tries < 4; tries += 1) {
    try {
      await attempt(oarSeq);
      return;
    } catch (error) {
      const fields = sequenceFields(error);
      if (fields === null) throw error;
      if (fields.expectedSeq !== undefined && fields.expectedSeq !== oarSeq) {
        oarSeq = fields.expectedSeq;
      } else {
        oarSeq = Number.MAX_SAFE_INTEGER;
      }
    }
  }
  throw new Error(`no free oarSeq for session ${input.sessionId} epoch ${input.runEpoch}`);
}
