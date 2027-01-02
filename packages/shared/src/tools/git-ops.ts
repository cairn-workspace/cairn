import { z } from 'zod';
import type { WorkspaceHookNoteData } from '../protocol/executor.js';
import type { LocalFolderActionResult, PlainFolderStepMeta } from '../protocol/machine-wire.js';
import type { LocalErrorReason, ProjectRepoKind } from '../protocol/project.js';
import type { StepKind } from '../protocol/step.js';
import type { OarPreparingStep } from '../protocol/stream.js';
import { RETRY_PARKED_MARK } from '../protocol/task-failure.js';

export const COMPARE_FILE_STATUSES = [
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
] as const;

export const compareFileSchema = z.object({
  status: z.enum(COMPARE_FILE_STATUSES),
  filename: z.string().min(1),
  previousFilename: z.string().min(1).nullable(),
  sha: z.string().nullable(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patchSha: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
export type CompareFile = z.infer<typeof compareFileSchema>;

export interface GitTreeEntry {
  name: string;
  path: string;
  type: 'blob' | 'tree';
  size: number | null;
}

export interface GitFileAtRef {
  size: number;
  content: Uint8Array;
}

export interface GitRefInfo {
  name: string;
  isDefault: boolean;
}

export interface GitOps {
  resolveCommit(dir: string, ref: string): Promise<string | null>;
  isGitRepo(dir: string): Promise<boolean>;
  lsTree(dir: string, commit: string, subPath?: string): Promise<GitTreeEntry[]>;
  readFileAt(dir: string, commit: string, path: string): Promise<GitFileAtRef | null>;
  localCompareFiles(dir: string, base: string, head: string): Promise<CompareFile[]>;
  listBranches(dir: string): Promise<{ defaultBranch: string | null; branches: GitRefInfo[] }>;
  isAncestor(dir: string, ancestor: string, commit: string): Promise<boolean>;
  updateBranchRef(dir: string, branch: string, commit: string): Promise<void>;
  denyPushes(dir: string, refPrefixes: readonly string[]): Promise<void>;
}

export interface GitCredentials {
  kind?: 'app' | 'unattributed' | undefined;
  username: string;
  password: string;
  expiresAt?: number;
}

export interface BoundGitCredentials extends GitCredentials {
  url: string;
  passwordFile?: string;
}

export type GitCredentialSource = 'integration' | 'machine';

export interface CommitIdentity {
  name: string;
  email: string;
}

export interface PushPublication {
  base: string | null;
  identity: CommitIdentity | null;
  stepId?: string;
}

export interface WorktreePrepareInput {
  projectId: string;
  conversationId: string;
  cloneUrl: string;
  repoKind?: ProjectRepoKind;
  workspacesRoot: string;
  credentials: BoundGitCredentials | null;
  hookCredentials?: BoundGitCredentials | null;
  refresh?: (() => Promise<BoundGitCredentials>) | undefined;
  baseBranch?: string | null;
  branch?: string;
  machineCredentialFallback?: boolean;
  stepKind?: StepKind;
  readonly?: boolean;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  sharedDirectories?: readonly string[];
  waitForSetup?: boolean;
  onPreparingStep?: (step: OarPreparingStep) => void;
}

export interface PreparedWorkspace {
  cwd: string;
  baseRepoDir: string;
  branch: string;
  defaultBranch: string;
  reused: boolean;
  hooks?: WorkspaceHookNoteData[];
  credentialSource?: GitCredentialSource;
  localBaseSyncFailure?: string;
  readonly?: boolean;
  copiedIncludeFiles?: string[];
  linkedSharedDirectories?: string[];
  setupPending?: Promise<void>;
  plainFolder?: {
    mode: 'isolated' | 'in-place';
    realFolder: string;
    baseCommit: string | null;
    checkpointsDisabled?: boolean;
  };
  release?: () => void;
}

export interface WorktreeArchiveSummary {
  conversationId: string;
  branch: string | null;
  baseRepoDir: string | null;
  lastActivityMs: number;
  archivedAtMs: number;
  reason: 'orphan' | 'reclaim';
  metadata?: Record<string, unknown>;
}

export interface OrphanCleanupInput {
  workspacesRoot: string;
  ttlMs: number;
  now: number;
  activeConversationIds: Iterable<string>;
  archiveMetadata?: Record<string, Record<string, unknown>>;
  reclaimUnpushedAfterGrace?: boolean;
}

export interface PlainFolderActionInput {
  workspacesRoot: string;
  projectId: string;
  buildId: string;
  stepId: string;
  realFolder: string;
  action: 'undo' | 'merge';
}

export interface WorktreeOps {
  prepare(input: WorktreePrepareInput): Promise<PreparedWorkspace>;
  commitAll(
    cwd: string,
    message: string,
    identity: CommitIdentity,
  ): Promise<{ committed: boolean; head: string | null; setupDrift: string[] }>;
  push(
    cwd: string,
    branch: string,
    credentials: BoundGitCredentials | null,
    publication: PushPublication,
  ): Promise<void>;
  mergeDefaultBranch(
    cwd: string,
    defaultBranch: string,
    credentials: BoundGitCredentials | null,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ output: string }>;
  headCommit(cwd: string): Promise<string | null>;
  countAhead(cwd: string, defaultBranch: string): Promise<number>;
  unpushedCommitCount?(cwd: string, ref?: string): Promise<number>;
  commitsAhead?(cwd: string, defaultBranch: string): Promise<string[]>;
  currentBranch?(cwd: string): Promise<string | null>;
  branchesWithNewCommits?(cwd: string, baseCommit: string, sinceMs: number): Promise<string[]>;
  fetchBranch?(cwd: string, branch: string): Promise<boolean>;
  isAncestor?(cwd: string, ancestor: string, ref: string): Promise<boolean>;
  hasCommitsSince?(cwd: string, baseCommit: string, sinceMs: number): Promise<boolean>;
  diffAgainstDefault?(cwd: string, defaultBranch: string): Promise<string>;
  restoreCheckpoint(cwd: string, commit: string): Promise<void>;
  cleanupOrphans(input: OrphanCleanupInput): Promise<string[]>;
  briefMarkerInRef?(cwd: string, ref: string): Promise<string[]>;
  plainFolderMeta?(cwd: string): PlainFolderStepMeta | null;
  runPlainFolderAction?(input: PlainFolderActionInput): Promise<LocalFolderActionResult>;
}

export const REMOTE_BRANCH_DIVERGED = 'remote branch diverged';

export class RemoteBranchDivergedError extends Error {
  constructor(branch: string) {
    super(
      `${RETRY_PARKED_MARK}: ${REMOTE_BRANCH_DIVERGED}: ${branch} — the published branch advanced while the workspace's worktree was checked out on another branch; reconcile it by hand, then retry the task`,
    );
    this.name = 'RemoteBranchDivergedError';
  }
}

export type LocalRepoUnreachableReason = Extract<
  LocalErrorReason,
  'not_found' | 'not_git' | 'protected_folder' | 'not_directory'
>;

export class LocalRepoUnreachableError extends Error {
  constructor(
    readonly repoPath: string,
    readonly reason: LocalRepoUnreachableReason,
  ) {
    super(`local repo unreachable: ${repoPath} (${reason})`);
    this.name = 'LocalRepoUnreachableError';
  }
}

export const READONLY_EXPORT_MARKER = '.cairn-readonly-export';

export class ReadOnlyWorkspaceError extends Error {
  constructor(cwd: string) {
    super(`readonly workspace rejects git writes: ${cwd}`);
    this.name = 'ReadOnlyWorkspaceError';
  }
}
