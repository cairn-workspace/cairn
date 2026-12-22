import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createSubagents, type SpawnOptions, type SubagentsOptions } from '@botiverse/oar/agents';
import {
  createOarHarnessRegistry,
  type HostToolDefinition,
  type Runtime,
  UnsupportedOptionError,
  VERIFIER_READONLY_TOOLS,
  verifierDisallowedToolsForRuntime,
} from '@cairn/oar-runtime';
import { type HarnessRuntime, SHARED_HELPER_CONSTRAINT_OPEN } from '@cairn/shared';
import type { HelperRegistrationResult, HelperUpload, UploadableSession } from './helper-upload.js';

export const MAX_HELPER_DEPTH = 1;

export const SHARED_READONLY_HELPER_CONSTRAINT = [
  SHARED_HELPER_CONSTRAINT_OPEN,
  'You are running in `workspaceMode: "shared"` on the parent Worker\'s live checkout.',
  'You are strictly read-only: NEVER write, edit, create, delete, stage, commit, or revert any files in this workspace (read/inspect/run read-only checks only).',
  'File-mutation tools are physically disabled where supported; any workspace modification will be automatically detected and reverted.',
].join(' ');

export type HelperWorkspaceMode = 'shared' | 'worktree';
export type HelperSendMode = 'followup' | 'steer' | 'queue';

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type GitExec = (args: readonly string[], cwd: string) => Promise<GitExecResult>;

type CapturedPathSnapshot =
  | { readonly kind: 'file'; readonly content: Buffer; readonly mode: number }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'dir' };

interface PorcelainEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath?: string;
}

export interface GitSnapshot {
  readonly isGitRepo: boolean;
  readonly head: string | null;
  readonly indexTree: string | null;
  readonly status: string;
  readonly entries: readonly PorcelainEntry[];
  readonly trackedPaths: ReadonlySet<string>;
  readonly dirtyFiles: ReadonlyMap<string, CapturedPathSnapshot>;
}

export interface HelperSubagentInfo {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId?: string;
  readonly state?: string;
  readonly turns?: number;
}

export interface HelperSubagentReport {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly outcome: unknown;
  readonly text: string;
  readonly log?: string;
  readonly endedAt: number;
}

export interface HelperSubagent {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly session?: UploadableSession;
  info(): HelperSubagentInfo;
  send(message: string, mode?: HelperSendMode): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): Promise<void>;
}

export type HelperSpawnResult =
  | { readonly kind: 'spawned'; readonly agent: HelperSubagent }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string };

export type HelperSpawnOptions = SpawnOptions & {
  readonly disallowedTools?: readonly string[];
};

export interface HelperSubagents {
  spawn(options: HelperSpawnOptions): Promise<HelperSpawnResult>;
  get(id: string): HelperSubagent | undefined;
  list(): readonly HelperSubagentInfo[];
  onReport(handler: (report: HelperSubagentReport) => void): () => void;
  close(): Promise<void>;
}

export interface HelperOptionItem {
  readonly runtime: string;
  readonly label?: string;
  readonly models?: readonly string[];
  readonly available?: boolean;
}

export interface HelperReportPayload {
  readonly parentSessionId: string;
  readonly machineId?: string;
  readonly helperId: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly outcome: unknown;
  readonly text: string;
  readonly log?: string;
  readonly endedAt: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly sharedWrite: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly diffstat?: string;
}

export interface HelperCrewTransport {
  listHelperOptions?(input: {
    readonly parentSessionId: string;
    readonly machineId?: string;
  }): Promise<readonly HelperOptionItem[]>;
  postHelperReport?(report: HelperReportPayload): Promise<void>;
}

export interface CallHelperInput {
  readonly runtime: string;
  readonly task: string;
  readonly name?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly workspaceMode?: HelperWorkspaceMode;
}

export type AdmitHelperResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code?: string };

export type AdmitHelperFn = (
  request: CallHelperInput,
) => Promise<AdmitHelperResult> | AdmitHelperResult;

export type CallHelperResult =
  | {
      readonly ok: true;
      readonly helperId: string;
      readonly sessionId: string;
      readonly state: string;
      readonly workspaceMode: HelperWorkspaceMode;
      readonly branch?: string;
    }
  | {
      readonly ok: false;
      readonly refused: true;
      readonly code: string;
      readonly reason: string;
    };

export interface SendHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly mode: HelperSendMode;
  readonly result?: unknown;
  readonly error?: string;
}

export interface AnswerHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly answered: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface MergeHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly merged: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly cleanedUp?: boolean;
  readonly conflict?: boolean;
  readonly error?: string;
}

export interface StopHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly stopped: boolean;
  readonly cleanedUp: boolean;
  readonly error?: string;
}

export interface WaitHelperEntry {
  readonly helperId: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly state: string;
  readonly turn: number;
  readonly outcome?: unknown;
  readonly text?: string;
  readonly endedAt?: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly sharedWrite: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly diffstat?: string;
}

export interface WaitHelpersResult {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly pendingHelperIds: readonly string[];
  readonly reports: readonly WaitHelperEntry[];
}

export interface HelperSummary {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly state: string;
  readonly turns: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly branch?: string;
  readonly sharedWrite: boolean;
  readonly pendingQuestion?: string;
}

export interface StartedHelper {
  readonly session: UploadableSession;
  readonly runtime: string;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly serverSessionId?: string | undefined;
  readonly stop: () => void;
}

export interface HelperCrewManagerOptions {
  readonly parentSessionId: string;
  readonly parentCwd: string;
  readonly machineId?: string;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly worktreeRoot?: string;
  readonly transport?: HelperCrewTransport;
  readonly helperOptions?: readonly HelperOptionItem[];
  readonly listOptions?: () => Promise<readonly HelperOptionItem[]> | readonly HelperOptionItem[];
  readonly admitHelper?: AdmitHelperFn;
  readonly registerHelper?: (input: {
    readonly runtime: string;
    readonly workspaceMode: HelperWorkspaceMode;
  }) => Promise<HelperRegistrationResult | undefined>;
  readonly waitHelperSlot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<'admitted' | 'cancelled'>;
  readonly reportHelperStatus?: (
    sessionId: string,
    status: 'failed' | 'interrupted',
  ) => Promise<void> | void;
  readonly envForRuntime?: (runtime: string) => Readonly<Record<string, string>> | undefined;
  readonly uploadHelper?: (helper: StartedHelper) => HelperUpload;
  readonly onReport?: (report: HelperReportPayload) => Promise<void> | void;
  readonly onError?: (error: unknown) => void;
  readonly subagentsOptions?: SubagentsOptions;
  readonly createSubagents?: () => HelperSubagents;
  readonly gitExec?: GitExec;
}

interface TrackedHelper {
  readonly id: string;
  agentId?: string;
  readonly name?: string;
  readonly runtime: string;
  sessionId: string;
  serverSessionId?: string;
  state: string;
  turns: number;
  activeTurn: boolean;
  latestReport?: WaitHelperEntry;
  readonly workspaceMode: HelperWorkspaceMode;
  cwd: string;
  branch?: string;
  worktreePath?: string;
  baseHead?: string;
  baselineSnapshot?: GitSnapshot;
  hasSharedBaselineRef: boolean;
  sharedWrite: boolean;
  pendingQuestion?: string;
  worktreeCleaned: boolean;
  upload?: HelperUpload;
  queuedAbort?: AbortController;
  serverStatusReported?: boolean;
}

const SHARED_READONLY_ENV_KEY = 'CAIRN_SHARED_READONLY_HELPER';
const DEFAULT_WAIT_HELPERS_TIMEOUT_MS = 120_000;

export async function defaultGitExec(args: readonly string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    const resolvedCwd = path.resolve(cwd);
    execFile(
      'git',
      [...args],
      {
        cwd,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(resolvedCwd) },
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout, stderr, exitCode: 0 });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : 1;
        resolve({
          ok: false,
          stdout,
          stderr: stderr || error.message,
          exitCode,
        });
      },
    );
  });
}

function sanitizeSlug(input: string | undefined): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    const isRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    let origPath: string | undefined;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      origPath = tokens[i + 1];
      i += 1;
    }
    entries.push({ xy, path: filePath, ...(origPath !== undefined ? { origPath } : {}) });
  }
  return entries;
}

function resolveSafeRelPath(
  cwd: string,
  relPath: string,
): {
  readonly resolvedCwd: string;
  readonly segments: readonly string[];
  readonly absPath: string;
} | null {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) return null;
  const rawSegments = relPath.split(/[\\/]+/).filter((seg) => seg !== '');
  if (rawSegments.length === 0) return null;
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') return null;
  }
  const resolvedCwd = path.resolve(cwd);
  const absPath = path.resolve(resolvedCwd, ...rawSegments);
  const relativeBack = path.relative(resolvedCwd, absPath);
  if (relativeBack === '' || relativeBack.startsWith('..') || path.isAbsolute(relativeBack)) {
    return null;
  }
  return { resolvedCwd, segments: rawSegments, absPath };
}

function hasIntermediateSymlink(resolvedCwd: string, segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segPath = path.join(resolvedCwd, ...segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function cleanIntermediateSymlinkOrNonDir(
  resolvedCwd: string,
  segments: readonly string[],
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const relPrefix = segments.slice(0, i + 1).join('/');
    if (allowedSymlinkSegments?.has(relPrefix)) continue;
    const segPath = path.join(resolvedCwd, ...segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        rmSync(segPath, { recursive: true, force: true });
        return;
      }
    } catch {
      return;
    }
  }
}

function safeRemoveRelPath(
  cwd: string,
  relPath: string,
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved) return;
  for (let i = 0; i < resolved.segments.length - 1; i += 1) {
    const relPrefix = resolved.segments.slice(0, i + 1).join('/');
    const segPath = path.join(resolved.resolvedCwd, ...resolved.segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink()) {
        if (!allowedSymlinkSegments?.has(relPrefix)) {
          rmSync(segPath, { recursive: true, force: true });
        }
        return;
      }
      if (!st.isDirectory()) return;
    } catch {
      return;
    }
  }
  rmSync(resolved.absPath, { recursive: true, force: true });
}

function safeRestorePathSnapshot(
  cwd: string,
  relPath: string,
  snap: CapturedPathSnapshot,
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved) return;
  cleanIntermediateSymlinkOrNonDir(resolved.resolvedCwd, resolved.segments, allowedSymlinkSegments);
  if (snap.kind === 'deleted') {
    safeRemoveRelPath(cwd, relPath, allowedSymlinkSegments);
    return;
  }
  if (snap.kind === 'file') {
    mkdirSync(path.dirname(resolved.absPath), { recursive: true });
    rmSync(resolved.absPath, { recursive: true, force: true });
    writeFileSync(resolved.absPath, snap.content, { mode: snap.mode });
    return;
  }
  if (snap.kind === 'symlink') {
    mkdirSync(path.dirname(resolved.absPath), { recursive: true });
    rmSync(resolved.absPath, { recursive: true, force: true });
    symlinkSync(snap.target, resolved.absPath);
    return;
  }
  if (snap.kind === 'dir') {
    try {
      const st = lstatSync(resolved.absPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        rmSync(resolved.absPath, { recursive: true, force: true });
      }
    } catch {
      mkdirSync(resolved.absPath, { recursive: true });
      return;
    }
    mkdirSync(resolved.absPath, { recursive: true });
  }
}

function capturePathSnapshot(cwd: string, relPath: string): CapturedPathSnapshot {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved || hasIntermediateSymlink(resolved.resolvedCwd, resolved.segments)) {
    return { kind: 'deleted' };
  }
  try {
    const st = lstatSync(resolved.absPath);
    if (st.isSymbolicLink()) {
      return { kind: 'symlink', target: readlinkSync(resolved.absPath) };
    }
    if (st.isFile()) {
      return { kind: 'file', content: readFileSync(resolved.absPath), mode: st.mode };
    }
    if (st.isDirectory()) {
      return { kind: 'dir' };
    }
    return { kind: 'deleted' };
  } catch {
    return { kind: 'deleted' };
  }
}

function collectNonGitEntries(
  rootCwd: string,
  relDir: string,
  out: Map<string, CapturedPathSnapshot>,
): void {
  const absDir = relDir === '' ? rootCwd : path.join(rootCwd, relDir);
  let dirents: Dirent[];
  try {
    dirents = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  if (relDir !== '' && dirents.length === 0) {
    out.set(relDir, { kind: 'dir' });
    return;
  }
  for (const dirent of dirents) {
    const relPath = relDir === '' ? dirent.name : `${relDir}/${dirent.name}`;
    const absPath = path.join(rootCwd, relPath);
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        out.set(relPath, { kind: 'symlink', target: readlinkSync(absPath) });
      } else if (st.isDirectory()) {
        collectNonGitEntries(rootCwd, relPath, out);
      } else if (st.isFile()) {
        out.set(relPath, { kind: 'file', content: readFileSync(absPath), mode: st.mode });
      }
    } catch {}
  }
}

function snapshotsDiffer(baseline: GitSnapshot, after: GitSnapshot): boolean {
  if (baseline.isGitRepo !== after.isGitRepo) return true;
  if (baseline.head !== after.head) return true;
  if (baseline.indexTree !== after.indexTree) return true;
  if (baseline.status !== after.status) return true;
  if (baseline.dirtyFiles.size !== after.dirtyFiles.size) return true;
  for (const [relPath, baseEntry] of baseline.dirtyFiles) {
    const afterEntry = after.dirtyFiles.get(relPath);
    if (!afterEntry || afterEntry.kind !== baseEntry.kind) return true;
    if (baseEntry.kind === 'file' && afterEntry.kind === 'file') {
      if (!baseEntry.content.equals(afterEntry.content) || baseEntry.mode !== afterEntry.mode) {
        return true;
      }
    } else if (baseEntry.kind === 'symlink' && afterEntry.kind === 'symlink') {
      if (baseEntry.target !== afterEntry.target) return true;
    }
  }
  return false;
}

function isRejectedSendResult(
  result: unknown,
): result is { readonly kind: 'rejected'; readonly code?: string; readonly reason?: string } {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { readonly kind?: unknown }).kind === 'rejected'
  );
}

function wrapRuntimesForReadOnlyHelpers(
  innerRuntimes: NonNullable<SubagentsOptions['runtimes']>,
  envForRuntime?: (runtime: string) => Readonly<Record<string, string>> | undefined,
): NonNullable<SubagentsOptions['runtimes']> {
  return {
    get(id: string): Runtime | undefined {
      const inner = innerRuntimes.get(id);
      if (inner === undefined) return undefined;
      const wrapped: Runtime = {
        ...inner,
        async session(installation, sessionOpts) {
          const rawEnv = sessionOpts.env;
          const isSharedReadOnly = rawEnv?.[SHARED_READONLY_ENV_KEY] === '1';
          const runtimeEnv = envForRuntime?.(id);
          const cleanedEnv: Record<string, string | null> | undefined =
            rawEnv !== undefined || runtimeEnv !== undefined
              ? { ...runtimeEnv, ...rawEnv }
              : undefined;
          if (cleanedEnv !== undefined) {
            delete cleanedEnv[SHARED_READONLY_ENV_KEY];
          }
          const baseOpts = {
            ...sessionOpts,
            ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
          };
          if (!isSharedReadOnly) {
            return inner.session(installation, baseOpts);
          }
          const plan = verifierDisallowedToolsForRuntime(
            id as HarnessRuntime,
            VERIFIER_READONLY_TOOLS,
            true,
          );
          if (plan.disallowedTools === undefined || plan.disallowedTools.length === 0) {
            return inner.session(installation, baseOpts);
          }
          try {
            return await inner.session(installation, {
              ...baseOpts,
              disallowedTools: plan.disallowedTools,
            });
          } catch (error) {
            if (error instanceof UnsupportedOptionError && error.option === 'disallowedTools') {
              return inner.session(installation, baseOpts);
            }
            throw error;
          }
        },
      };
      return wrapped;
    },
  };
}

export class HelperCrewManager {
  readonly parentSessionId: string;
  readonly parentCwd: string;
  readonly machineId?: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly worktreeRoot: string;

  private readonly subagents: HelperSubagents;
  private readonly gitExec: GitExec;
  private readonly transport?: HelperCrewTransport;
  private readonly staticOptions?: readonly HelperOptionItem[];
  private readonly listOptionsCallback?: () =>
    | Promise<readonly HelperOptionItem[]>
    | readonly HelperOptionItem[];
  private readonly admitHelperCallback?: AdmitHelperFn;
  private readonly registerHelperCallback?: HelperCrewManagerOptions['registerHelper'];
  private readonly waitHelperSlotCallback?: HelperCrewManagerOptions['waitHelperSlot'];
  private readonly reportHelperStatusCallback?: HelperCrewManagerOptions['reportHelperStatus'];
  private readonly uploadHelperCallback?: HelperCrewManagerOptions['uploadHelper'];
  private readonly onReportCallback?: (report: HelperReportPayload) => Promise<void> | void;
  private readonly onErrorCallback?: (error: unknown) => void;
  private readonly helpers = new Map<string, TrackedHelper>();
  private readonly agentIdToHelperId = new Map<string, string>();
  private nextQueuedId = 1;
  private readonly earlyReports = new Map<string, HelperSubagentReport[]>();
  private readonly reportWaiters = new Set<() => void>();
  private readonly unsubscribeReport: () => void;
  private reportQueue: Promise<void> = Promise.resolve();
  private sharedBaseline: { snapshot: GitSnapshot; activeCount: number } | null = null;
  private sharedBaselineLock: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: HelperCrewManagerOptions) {
    this.parentSessionId = options.parentSessionId;
    this.parentCwd = options.parentCwd;
    this.depth = options.depth ?? 0;
    this.maxDepth = Math.min(options.maxDepth ?? MAX_HELPER_DEPTH, MAX_HELPER_DEPTH);
    this.worktreeRoot =
      options.worktreeRoot ?? path.resolve(options.parentCwd, '..', '.cairn-helpers');
    this.gitExec = options.gitExec ?? defaultGitExec;

    if (options.machineId !== undefined) this.machineId = options.machineId;
    if (options.transport !== undefined) this.transport = options.transport;
    if (options.helperOptions !== undefined) this.staticOptions = options.helperOptions;
    if (options.listOptions !== undefined) this.listOptionsCallback = options.listOptions;
    if (options.admitHelper !== undefined) this.admitHelperCallback = options.admitHelper;
    if (options.registerHelper !== undefined) this.registerHelperCallback = options.registerHelper;
    if (options.waitHelperSlot !== undefined) this.waitHelperSlotCallback = options.waitHelperSlot;
    if (options.reportHelperStatus !== undefined)
      this.reportHelperStatusCallback = options.reportHelperStatus;
    if (options.uploadHelper !== undefined) this.uploadHelperCallback = options.uploadHelper;
    if (options.onReport !== undefined) this.onReportCallback = options.onReport;
    if (options.onError !== undefined) this.onErrorCallback = options.onError;

    this.subagents = options.createSubagents
      ? options.createSubagents()
      : createSubagents({
          maxDepth: MAX_HELPER_DEPTH,
          maxRunning: Number.MAX_SAFE_INTEGER,
          ...options.subagentsOptions,
          runtimes: wrapRuntimesForReadOnlyHelpers(
            options.subagentsOptions?.runtimes ?? createOarHarnessRegistry(),
            options.envForRuntime,
          ),
        });

    this.unsubscribeReport = this.subagents.onReport((report) => {
      this.enqueueReport(report);
    });
  }

  private enqueueReport(report: HelperSubagentReport): void {
    this.reportQueue = this.reportQueue
      .then(() => this.handleSubagentReport(report))
      .catch((error) => {
        this.onErrorCallback?.(error);
      })
      .finally(() => {
        this.notifyReportWaiters();
      });
  }

  private async withSharedBaselineLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.sharedBaselineLock;
    let release!: () => void;
    this.sharedBaselineLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async acquireSharedBaseline(): Promise<GitSnapshot> {
    return this.withSharedBaselineLock(async () => {
      if (this.sharedBaseline === null) {
        const snapshot = await this.snapshotGitState(this.parentCwd);
        this.sharedBaseline = { snapshot, activeCount: 1 };
      } else {
        this.sharedBaseline.activeCount += 1;
      }
      return this.sharedBaseline.snapshot;
    });
  }

  private async releaseSharedBaseline(restoreIfChanged: boolean): Promise<boolean> {
    return this.withSharedBaselineLock(async () => {
      const entry = this.sharedBaseline;
      if (!entry) return false;
      entry.activeCount = Math.max(0, entry.activeCount - 1);
      let sharedWrite = false;
      try {
        if (restoreIfChanged) {
          const after = await this.snapshotGitState(this.parentCwd);
          if (snapshotsDiffer(entry.snapshot, after)) {
            sharedWrite = true;
            await this.restoreGitState(this.parentCwd, entry.snapshot, after);
          }
        }
      } finally {
        if (entry.activeCount === 0) {
          this.sharedBaseline = null;
        }
      }
      return sharedWrite;
    });
  }

  private notifyReportWaiters(): void {
    for (const waiter of this.reportWaiters) {
      waiter();
    }
  }

  async flushReports(): Promise<void> {
    await this.reportQueue;
  }

  async listHelperOptions(): Promise<readonly HelperOptionItem[]> {
    if (this.listOptionsCallback) return await this.listOptionsCallback();
    if (this.transport?.listHelperOptions) {
      return await this.transport.listHelperOptions({
        parentSessionId: this.parentSessionId,
        ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
      });
    }
    return this.staticOptions ?? [];
  }

  async callHelper(input: CallHelperInput): Promise<CallHelperResult> {
    if (this.closed) {
      return {
        ok: false,
        refused: true,
        code: 'crew_closed',
        reason: 'Helper crew manager is already closed.',
      };
    }
    if (this.depth >= this.maxDepth) {
      return {
        ok: false,
        refused: true,
        code: 'max_depth_exceeded',
        reason: `Helper spawning is limited to depth ${this.maxDepth}.`,
      };
    }
    if (this.admitHelperCallback) {
      const admission = await this.admitHelperCallback(input);
      if (!admission.allowed) {
        return {
          ok: false,
          refused: true,
          code: admission.code ?? 'admission_denied',
          reason: admission.reason,
        };
      }
    }

    const workspaceMode: HelperWorkspaceMode = input.workspaceMode ?? 'shared';
    const registration = this.registerHelperCallback
      ? await this.registerHelperCallback({ runtime: input.runtime, workspaceMode })
      : undefined;
    if (this.closed) {
      this.reportPreUploadTermination(registration?.sessionId, 'interrupted');
      return {
        ok: false,
        refused: true,
        code: 'session_closed',
        reason: 'Helper crew is closed.',
      };
    }
    if (registration?.queued === true) {
      const helperId = this.allocateHelperId(input.name, input.runtime);
      const queuedAbort = new AbortController();
      const queuedRecord: TrackedHelper = {
        id: helperId,
        runtime: input.runtime,
        sessionId: registration.sessionId,
        serverSessionId: registration.sessionId,
        state: 'queued',
        turns: 0,
        activeTurn: true,
        workspaceMode,
        cwd: this.parentCwd,
        hasSharedBaselineRef: false,
        sharedWrite: false,
        worktreeCleaned: false,
        queuedAbort,
        ...(input.name !== undefined ? { name: input.name } : {}),
      };
      this.helpers.set(helperId, queuedRecord);
      void this.waitAndStartQueuedHelper(queuedRecord, input);
      return {
        ok: true,
        helperId,
        sessionId: registration.sessionId,
        state: 'queued',
        workspaceMode,
      };
    }
    const serverSessionId = registration?.sessionId;
    let targetCwd = this.parentCwd;
    let branch: string | undefined;
    let worktreePath: string | undefined;
    let baseHead: string | undefined;
    let baselineSnapshot: GitSnapshot | undefined;

    if (workspaceMode === 'shared') {
      baselineSnapshot = await this.acquireSharedBaseline();
    } else {
      const created = await this.createWorktree(input.name);
      if (!created.ok) {
        this.reportPreUploadTermination(serverSessionId, 'failed');
        return {
          ok: false,
          refused: true,
          code: 'worktree_create_failed',
          reason: created.error,
        };
      }
      targetCwd = created.worktreePath;
      worktreePath = created.worktreePath;
      branch = created.branch;
      baseHead = created.baseHead;
    }

    const disallowedPlan =
      workspaceMode === 'shared'
        ? verifierDisallowedToolsForRuntime(
            input.runtime as HarnessRuntime,
            VERIFIER_READONLY_TOOLS,
            true,
          )
        : undefined;
    const effectiveTask =
      workspaceMode === 'shared'
        ? `${SHARED_READONLY_HELPER_CONSTRAINT}\n\n${input.task}`
        : input.task;

    const spawnOptions: HelperSpawnOptions = {
      runtime: input.runtime,
      task: effectiveTask,
      cwd: targetCwd,
      env: {
        CAIRN_HELPER_DEPTH: String(this.depth + 1),
        CAIRN_PARENT_SESSION_ID: this.parentSessionId,
        ...(workspaceMode === 'shared' ? { [SHARED_READONLY_ENV_KEY]: '1' } : {}),
      },
      ...(disallowedPlan?.disallowedTools !== undefined
        ? { disallowedTools: disallowedPlan.disallowedTools }
        : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    };

    let spawnResult: HelperSpawnResult;
    try {
      spawnResult = await this.subagents.spawn(spawnOptions);
    } catch (error) {
      this.reportPreUploadTermination(serverSessionId, 'failed');
      if (workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      throw error;
    }

    if (spawnResult.kind === 'refused') {
      this.reportPreUploadTermination(serverSessionId, 'failed');
      if (workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      return {
        ok: false,
        refused: true,
        code: spawnResult.code,
        reason: spawnResult.reason,
      };
    }

    const agent = spawnResult.agent;
    if (this.closed) {
      await agent.close().catch(() => {});
      this.reportPreUploadTermination(serverSessionId, 'interrupted');
      if (workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      return {
        ok: false,
        refused: true,
        code: 'session_closed',
        reason: 'Helper crew is closed.',
      };
    }
    const info = agent.info();
    const sessionId = info.sessionId ?? agent.session?.id ?? agent.id;
    const state = info.state ?? 'running';
    const name = input.name ?? agent.name ?? info.name;

    const upload =
      agent.session !== undefined
        ? this.uploadHelperCallback?.({
            session: agent.session,
            runtime: agent.runtime,
            workspaceMode,
            ...(serverSessionId !== undefined ? { serverSessionId } : {}),
            stop: () => {
              void this.stopHelper(agent.id).catch((error) => this.onErrorCallback?.(error));
            },
          })
        : undefined;

    this.agentIdToHelperId.set(agent.id, agent.id);
    this.helpers.set(agent.id, {
      id: agent.id,
      agentId: agent.id,
      runtime: agent.runtime,
      ...(serverSessionId !== undefined ? { serverSessionId } : {}),
      sessionId,
      state,
      turns: info.turns ?? 0,
      activeTurn: true,
      workspaceMode,
      cwd: targetCwd,
      hasSharedBaselineRef: workspaceMode === 'shared',
      sharedWrite: false,
      worktreeCleaned: false,
      ...(name !== undefined ? { name } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(baseHead !== undefined ? { baseHead } : {}),
      ...(baselineSnapshot !== undefined ? { baselineSnapshot } : {}),
      ...(upload !== undefined ? { upload } : {}),
    });

    const bufferedReports = this.earlyReports.get(agent.id);
    if (bufferedReports && bufferedReports.length > 0) {
      this.earlyReports.delete(agent.id);
      for (const buffered of bufferedReports) {
        this.enqueueReport(buffered);
      }
    }

    return {
      ok: true,
      helperId: agent.id,
      sessionId,
      state,
      workspaceMode,
      ...(branch !== undefined ? { branch } : {}),
    };
  }

  private allocateHelperId(name: string | undefined, runtime: string): string {
    const trimmed = name?.trim();
    if (trimmed && !this.helpers.has(trimmed)) return trimmed;
    const base = trimmed && trimmed.length > 0 ? trimmed : runtime;
    let candidate = `${base}-${this.nextQueuedId++}`;
    while (this.helpers.has(candidate)) {
      candidate = `${base}-${this.nextQueuedId++}`;
    }
    return candidate;
  }

  private agentFor(helperId: string): HelperSubagent | undefined {
    const record = this.helpers.get(helperId);
    return this.subagents.get(record?.agentId ?? helperId);
  }

  private async waitAndStartQueuedHelper(
    record: TrackedHelper,
    input: CallHelperInput,
  ): Promise<void> {
    const controller = record.queuedAbort;
    const serverSessionId = record.serverSessionId;
    if (!controller || !serverSessionId) return;
    let outcome: 'admitted' | 'cancelled' = 'admitted';
    if (this.waitHelperSlotCallback) {
      try {
        outcome = await this.waitHelperSlotCallback(serverSessionId, controller.signal);
      } catch (error) {
        this.onErrorCallback?.(error);
        outcome = 'cancelled';
      }
    }
    delete record.queuedAbort;
    if (
      outcome !== 'admitted' ||
      this.closed ||
      controller.signal.aborted ||
      record.state !== 'queued'
    ) {
      if (outcome === 'admitted') {
        this.reportPreUploadTermination(serverSessionId, 'interrupted', record);
      }
      record.state = 'stopped';
      record.activeTurn = false;
      this.notifyReportWaiters();
      return;
    }
    let targetCwd = this.parentCwd;
    let branch: string | undefined;
    let worktreePath: string | undefined;
    let baseHead: string | undefined;
    let baselineSnapshot: GitSnapshot | undefined;
    if (record.workspaceMode === 'shared') {
      baselineSnapshot = await this.acquireSharedBaseline();
    } else {
      const created = await this.createWorktree(input.name ?? record.id);
      if (!created.ok) {
        this.reportPreUploadTermination(serverSessionId, 'failed', record);
        record.state = 'closed';
        record.activeTurn = false;
        this.notifyReportWaiters();
        return;
      }
      targetCwd = created.worktreePath;
      worktreePath = created.worktreePath;
      branch = created.branch;
      baseHead = created.baseHead;
    }
    if (this.closed || controller.signal.aborted || record.state !== 'queued') {
      this.reportPreUploadTermination(serverSessionId, 'interrupted', record);
      if (record.workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      record.state = 'stopped';
      record.activeTurn = false;
      this.notifyReportWaiters();
      return;
    }
    const disallowedPlan =
      record.workspaceMode === 'shared'
        ? verifierDisallowedToolsForRuntime(
            input.runtime as HarnessRuntime,
            VERIFIER_READONLY_TOOLS,
            true,
          )
        : undefined;
    const effectiveTask =
      record.workspaceMode === 'shared'
        ? `${SHARED_READONLY_HELPER_CONSTRAINT}\n\n${input.task}`
        : input.task;
    let spawnResult: HelperSpawnResult;
    try {
      spawnResult = await this.subagents.spawn({
        runtime: input.runtime,
        task: effectiveTask,
        cwd: targetCwd,
        env: {
          CAIRN_HELPER_DEPTH: String(this.depth + 1),
          CAIRN_PARENT_SESSION_ID: this.parentSessionId,
          ...(record.workspaceMode === 'shared' ? { [SHARED_READONLY_ENV_KEY]: '1' } : {}),
        },
        ...(disallowedPlan?.disallowedTools !== undefined
          ? { disallowedTools: disallowedPlan.disallowedTools }
          : {}),
        name: record.id,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      });
    } catch (error) {
      this.reportPreUploadTermination(serverSessionId, 'failed', record);
      if (record.workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      record.state = 'closed';
      record.activeTurn = false;
      this.onErrorCallback?.(error);
      this.notifyReportWaiters();
      return;
    }
    if (spawnResult.kind === 'refused') {
      this.reportPreUploadTermination(serverSessionId, 'failed', record);
      if (record.workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      record.state = 'closed';
      record.activeTurn = false;
      this.notifyReportWaiters();
      return;
    }
    const agent = spawnResult.agent;
    if (this.closed || controller.signal.aborted || record.state !== 'queued') {
      await agent.close().catch(() => {});
      this.reportPreUploadTermination(serverSessionId, 'interrupted', record);
      if (record.workspaceMode === 'shared') await this.releaseSharedBaseline(true);
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      record.state = 'stopped';
      record.activeTurn = false;
      this.notifyReportWaiters();
      return;
    }
    const info = agent.info();
    this.agentIdToHelperId.set(agent.id, record.id);
    record.agentId = agent.id;
    record.sessionId = info.sessionId ?? agent.session?.id ?? record.sessionId;
    record.state = info.state ?? 'running';
    record.turns = info.turns ?? 0;
    record.cwd = targetCwd;
    record.hasSharedBaselineRef = record.workspaceMode === 'shared';
    if (branch !== undefined) record.branch = branch;
    if (worktreePath !== undefined) record.worktreePath = worktreePath;
    if (baseHead !== undefined) record.baseHead = baseHead;
    if (baselineSnapshot !== undefined) record.baselineSnapshot = baselineSnapshot;
    if (agent.session !== undefined && this.uploadHelperCallback) {
      record.upload = this.uploadHelperCallback({
        session: agent.session,
        runtime: agent.runtime,
        workspaceMode: record.workspaceMode,
        serverSessionId,
        stop: () => {
          void this.stopHelper(record.id).catch((error) => this.onErrorCallback?.(error));
        },
      });
    }
    const bufferedReports = this.earlyReports.get(agent.id);
    if (bufferedReports && bufferedReports.length > 0) {
      this.earlyReports.delete(agent.id);
      for (const buffered of bufferedReports) {
        this.enqueueReport(buffered);
      }
    }
    this.notifyReportWaiters();
  }

  async sendHelper(
    helperId: string,
    message: string,
    mode: HelperSendMode = 'followup',
  ): Promise<SendHelperResult> {
    const agent = this.agentFor(helperId);
    const record = this.helpers.get(helperId);
    if (!agent || !record) {
      return { ok: false, helperId, mode, error: `Unknown helper: ${helperId}` };
    }
    const prevState = record.state;
    const prevActiveTurn = record.activeTurn;
    const prevBaseline = record.baselineSnapshot;
    let acquiredHere = false;
    if (record.workspaceMode === 'shared' && !record.hasSharedBaselineRef) {
      record.baselineSnapshot = await this.acquireSharedBaseline();
      record.hasSharedBaselineRef = true;
      acquiredHere = true;
    }
    record.state = 'running';
    record.activeTurn = true;

    let result: unknown;
    try {
      result = await agent.send(message, mode);
    } catch (error) {
      if (acquiredHere && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        await this.releaseSharedBaseline(true);
        if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
        else delete record.baselineSnapshot;
      }
      record.state = prevState;
      record.activeTurn = prevActiveTurn;
      this.notifyReportWaiters();
      throw error;
    }

    if (!result || isRejectedSendResult(result)) {
      if (acquiredHere && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        await this.releaseSharedBaseline(true);
        if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
        else delete record.baselineSnapshot;
      }
      record.state = prevState;
      record.activeTurn = prevActiveTurn;
      this.notifyReportWaiters();
      return {
        ok: false,
        helperId,
        mode,
        result,
        error: isRejectedSendResult(result)
          ? (result.reason ?? result.code ?? 'Helper send was rejected.')
          : 'Helper send returned no result.',
      };
    }

    return { ok: true, helperId, mode, result };
  }

  markPendingQuestion(helperId: string, question: string): void {
    const record = this.helpers.get(helperId);
    if (record) record.pendingQuestion = question;
  }

  async answerHelper(helperId: string, answer: string): Promise<AnswerHelperResult> {
    const agent = this.subagents.get(helperId);
    const record = this.helpers.get(helperId);
    if (!agent || !record) {
      return { ok: false, helperId, answered: false, error: `Unknown helper: ${helperId}` };
    }
    const prevState = record.state;
    const prevActiveTurn = record.activeTurn;
    const prevBaseline = record.baselineSnapshot;
    const prevPendingQuestion = record.pendingQuestion;
    delete record.pendingQuestion;
    let acquiredHere = false;
    if (record.workspaceMode === 'shared' && !record.hasSharedBaselineRef) {
      record.baselineSnapshot = await this.acquireSharedBaseline();
      record.hasSharedBaselineRef = true;
      acquiredHere = true;
    }
    record.state = 'running';
    record.activeTurn = true;

    let result: unknown;
    try {
      result = await agent.send(answer, 'followup');
    } catch (error) {
      if (acquiredHere && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        await this.releaseSharedBaseline(true);
        if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
        else delete record.baselineSnapshot;
      }
      record.state = prevState;
      record.activeTurn = prevActiveTurn;
      if (prevPendingQuestion !== undefined) record.pendingQuestion = prevPendingQuestion;
      this.notifyReportWaiters();
      throw error;
    }

    if (!result || isRejectedSendResult(result)) {
      if (acquiredHere && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        await this.releaseSharedBaseline(true);
        if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
        else delete record.baselineSnapshot;
      }
      record.state = prevState;
      record.activeTurn = prevActiveTurn;
      if (prevPendingQuestion !== undefined) record.pendingQuestion = prevPendingQuestion;
      this.notifyReportWaiters();
      return {
        ok: false,
        helperId,
        answered: false,
        result,
        error: isRejectedSendResult(result)
          ? (result.reason ?? result.code ?? 'Helper answer was rejected.')
          : 'Helper answer returned no result.',
      };
    }

    return { ok: true, helperId, answered: true, result };
  }

  private async settleClosedTargets(targets: readonly TrackedHelper[]): Promise<void> {
    for (const target of targets) {
      if (!target.activeTurn || target.state === 'stopped' || target.state === 'closed') continue;
      const liveState = this.subagents.get(target.agentId ?? target.id)?.info().state;
      if (liveState === 'closed') {
        target.state = 'closed';
        target.activeTurn = false;
        if (target.workspaceMode === 'shared' && target.hasSharedBaselineRef) {
          target.hasSharedBaselineRef = false;
          const wrote = await this.releaseSharedBaseline(true);
          if (wrote) target.sharedWrite = true;
        }
      }
    }
  }

  async waitHelpers(
    helperIds?: readonly string[],
    timeoutMs = DEFAULT_WAIT_HELPERS_TIMEOUT_MS,
  ): Promise<WaitHelpersResult> {
    const normalizedIds =
      helperIds !== undefined && helperIds.length > 0
        ? [...new Set(helperIds.map((id) => id.trim()).filter((id) => id !== ''))]
        : null;

    const selectTargets = (): TrackedHelper[] => {
      if (normalizedIds !== null) {
        return normalizedIds
          .map((id) => this.helpers.get(id))
          .filter((item): item is TrackedHelper => item !== undefined);
      }
      return [...this.helpers.values()];
    };

    const isPending = (t: TrackedHelper): boolean =>
      t.activeTurn && t.state !== 'stopped' && t.state !== 'closed';
    const hasPending = (targets: readonly TrackedHelper[]): boolean => targets.some(isPending);

    const safeTimeoutMs = Math.max(0, timeoutMs);
    const deadline = Date.now() + safeTimeoutMs;

    await this.flushReports();
    let targets = selectTargets();
    await this.settleClosedTargets(targets);
    while (!this.closed && hasPending(targets)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.reportWaiters.delete(onNotify);
          resolve();
        }, remaining);
        const onNotify = () => {
          clearTimeout(timer);
          this.reportWaiters.delete(onNotify);
          resolve();
        };
        this.reportWaiters.add(onNotify);
      });
      await this.flushReports();
      targets = selectTargets();
      await this.settleClosedTargets(targets);
    }

    const pendingHelperIds = targets.filter(isPending).map((t) => t.id);

    const reports: WaitHelperEntry[] = targets.map((t) => {
      if (t.latestReport !== undefined) {
        return { ...t.latestReport, state: t.state, sharedWrite: t.sharedWrite };
      }
      return {
        helperId: t.id,
        runtime: t.runtime,
        sessionId: t.sessionId,
        state: t.state,
        turn: t.turns,
        workspaceMode: t.workspaceMode,
        sharedWrite: t.sharedWrite,
        ...(t.name !== undefined ? { name: t.name } : {}),
        ...(t.branch !== undefined ? { branch: t.branch } : {}),
      };
    });

    return {
      ok: true,
      timedOut: pendingHelperIds.length > 0,
      pendingHelperIds,
      reports,
    };
  }

  async mergeHelper(helperId: string, cleanup = false): Promise<MergeHelperResult> {
    const record = this.helpers.get(helperId);
    if (!record) {
      return { ok: false, helperId, merged: false, error: `Unknown helper: ${helperId}` };
    }
    if (record.workspaceMode !== 'worktree' || !record.branch || !record.worktreePath) {
      return {
        ok: false,
        helperId,
        merged: false,
        error: `Helper ${helperId} is not running in worktree mode.`,
      };
    }

    if (!record.worktreeCleaned) {
      const helperStatus = await this.gitExec(['status', '--porcelain'], record.worktreePath);
      if (!helperStatus.ok) {
        return {
          ok: false,
          helperId,
          merged: false,
          branch: record.branch,
          error: helperStatus.stderr.trim() || 'Failed to inspect helper worktree status.',
        };
      }
      if (helperStatus.stdout.trim().length > 0) {
        return {
          ok: false,
          helperId,
          merged: false,
          branch: record.branch,
          error: 'Helper worktree has uncommitted changes; commit or discard them before merging.',
        };
      }
    }

    const parentStatus = await this.gitExec(['status', '--porcelain'], this.parentCwd);
    if (!parentStatus.ok) {
      return {
        ok: false,
        helperId,
        merged: false,
        branch: record.branch,
        error: parentStatus.stderr.trim() || 'Failed to inspect parent workspace status.',
      };
    }
    if (parentStatus.stdout.trim().length > 0) {
      return {
        ok: false,
        helperId,
        merged: false,
        branch: record.branch,
        error: 'Parent workspace has uncommitted changes; commit or stash them before merging.',
      };
    }

    const mergeRes = await this.gitExec(['merge', '--no-edit', record.branch], this.parentCwd);
    if (!mergeRes.ok) {
      await this.gitExec(['merge', '--abort'], this.parentCwd);
      return {
        ok: false,
        helperId,
        merged: false,
        branch: record.branch,
        conflict: true,
        error:
          mergeRes.stderr.trim() ||
          mergeRes.stdout.trim() ||
          `Failed to merge branch ${record.branch}.`,
      };
    }

    const headRes = await this.gitExec(['rev-parse', 'HEAD'], this.parentCwd);
    const headSha = headRes.ok ? headRes.stdout.trim() : undefined;

    let cleanedUp = false;
    if (cleanup && !record.worktreeCleaned) {
      await this.cleanupWorktree(record.worktreePath, record.branch, false);
      record.worktreeCleaned = true;
      cleanedUp = true;
    }

    return {
      ok: true,
      helperId,
      merged: true,
      branch: record.branch,
      cleanedUp,
      ...(headSha !== undefined ? { headSha } : {}),
    };
  }

  async stopHelper(helperId: string, cleanupWorktree = false): Promise<StopHelperResult> {
    const record = this.helpers.get(helperId);
    const agent = this.agentFor(helperId);
    record?.queuedAbort?.abort();
    if (record) delete record.queuedAbort;
    if (!record && !agent) {
      return {
        ok: false,
        helperId,
        stopped: false,
        cleanedUp: false,
        error: `Unknown helper: ${helperId}`,
      };
    }
    if (agent) {
      try {
        await agent.interrupt();
      } catch {
        // Best-effort interrupt before closing the helper session.
      }
      await agent.close();
    }
    let cleanedUp = false;
    if (record) {
      if (record.upload) {
        record.upload.end();
      } else {
        this.reportPreUploadTermination(record.serverSessionId, 'interrupted', record);
      }
      record.state = 'stopped';
      record.activeTurn = false;
      delete record.pendingQuestion;
      if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        const wrote = await this.releaseSharedBaseline(true);
        if (wrote) record.sharedWrite = true;
      }
      if (
        cleanupWorktree &&
        record.workspaceMode === 'worktree' &&
        record.worktreePath &&
        record.branch &&
        !record.worktreeCleaned
      ) {
        await this.cleanupWorktree(record.worktreePath, record.branch, true);
        record.worktreeCleaned = true;
        cleanedUp = true;
      }
    }
    this.notifyReportWaiters();
    return { ok: true, helperId, stopped: true, cleanedUp };
  }

  listHelpers(): readonly HelperSummary[] {
    const liveById = new Map<string, HelperSubagentInfo>();
    for (const info of this.subagents.list()) liveById.set(info.id, info);

    const result: HelperSummary[] = [];
    for (const record of this.helpers.values()) {
      const live = liveById.get(record.agentId ?? record.id);
      const state = record.state === 'stopped' ? 'stopped' : (live?.state ?? record.state);
      result.push({
        id: record.id,
        runtime: record.runtime,
        sessionId: live?.sessionId ?? record.sessionId,
        state,
        turns: live?.turns ?? record.turns,
        workspaceMode: record.workspaceMode,
        sharedWrite: record.sharedWrite,
        ...(record.name !== undefined ? { name: record.name } : {}),
        ...(record.branch !== undefined ? { branch: record.branch } : {}),
        ...(record.pendingQuestion !== undefined
          ? { pendingQuestion: record.pendingQuestion }
          : {}),
      });
    }
    return result;
  }

  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeReport();
    this.notifyReportWaiters();
    for (const record of this.helpers.values()) {
      record.queuedAbort?.abort();
      delete record.queuedAbort;
    }
    await this.subagents.close();
    for (const record of this.helpers.values()) {
      if (record.upload) {
        record.upload.end();
      } else {
        this.reportPreUploadTermination(record.serverSessionId, 'interrupted', record);
      }
      record.state = 'stopped';
      record.activeTurn = false;
      if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        await this.releaseSharedBaseline(true);
      }
      if (
        record.workspaceMode === 'worktree' &&
        record.worktreePath &&
        record.branch &&
        !record.worktreeCleaned
      ) {
        await this.cleanupWorktree(record.worktreePath, record.branch, true);
        record.worktreeCleaned = true;
      }
    }
    this.earlyReports.clear();
    this.notifyReportWaiters();
  }

  private reportPreUploadTermination(
    serverSessionId: string | undefined,
    status: 'failed' | 'interrupted',
    record?: TrackedHelper,
  ): void {
    if (serverSessionId === undefined || this.reportHelperStatusCallback === undefined) return;
    if (record?.upload !== undefined || record?.serverStatusReported === true) return;
    if (record !== undefined) record.serverStatusReported = true;
    void Promise.resolve(this.reportHelperStatusCallback(serverSessionId, status)).catch(
      (error) => {
        this.onErrorCallback?.(error);
      },
    );
  }

  private async handleSubagentReport(report: HelperSubagentReport): Promise<void> {
    const helperId = this.agentIdToHelperId.get(report.id) ?? report.id;
    const record = this.helpers.get(helperId);
    if (!record) {
      const list = this.earlyReports.get(report.id) ?? [];
      list.push(report);
      this.earlyReports.set(report.id, list);
      return;
    }

    let sharedWrite = false;
    let branch: string | undefined;
    let headSha: string | undefined;
    let diffstat: string | undefined;

    record.turns = Math.max(record.turns, report.turn);
    record.sessionId = report.sessionId;
    if (record.state !== 'stopped') record.state = 'idle';

    try {
      if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
        record.hasSharedBaselineRef = false;
        sharedWrite = await this.releaseSharedBaseline(true);
        if (sharedWrite) record.sharedWrite = true;
      } else if (record.workspaceMode === 'worktree' && record.worktreePath) {
        branch = record.branch;
        const headRes = await this.gitExec(['rev-parse', 'HEAD'], record.worktreePath);
        if (headRes.ok) headSha = headRes.stdout.trim();
        if (record.baseHead && headSha) {
          const statRes = await this.gitExec(
            ['diff', '--stat', `${record.baseHead}..${headSha}`],
            record.worktreePath,
          );
          if (statRes.ok) diffstat = statRes.stdout.trim();
        }
      }
    } catch (error) {
      this.onErrorCallback?.(error);
    } finally {
      record.latestReport = {
        helperId: report.id,
        runtime: report.runtime,
        sessionId: report.sessionId,
        state: record.state,
        turn: report.turn,
        outcome: report.outcome,
        text: report.text,
        endedAt: report.endedAt,
        workspaceMode: record.workspaceMode,
        sharedWrite: record.sharedWrite,
        ...(report.name !== undefined ? { name: report.name } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(headSha !== undefined ? { headSha } : {}),
        ...(diffstat !== undefined ? { diffstat } : {}),
      };
      record.activeTurn = false;
    }

    const payload: HelperReportPayload = {
      parentSessionId: this.parentSessionId,
      helperId: report.id,
      runtime: report.runtime,
      sessionId: report.sessionId,
      turn: report.turn,
      outcome: report.outcome,
      text: report.text,
      endedAt: report.endedAt,
      workspaceMode: record.workspaceMode,
      sharedWrite,
      ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
      ...(report.name !== undefined ? { name: report.name } : {}),
      ...(report.log !== undefined ? { log: report.log } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(headSha !== undefined ? { headSha } : {}),
      ...(diffstat !== undefined ? { diffstat } : {}),
    };

    if (this.transport?.postHelperReport) {
      await this.transport.postHelperReport(payload);
    }
    if (this.onReportCallback) {
      await this.onReportCallback(payload);
    }
  }

  private async isOwnGitWorktreeRoot(cwd: string): Promise<boolean> {
    if (!existsSync(path.join(cwd, '.git'))) return false;
    const topRes = await this.gitExec(['rev-parse', '--show-toplevel'], cwd);
    if (!topRes.ok) return false;
    try {
      return realpathSync(topRes.stdout.trim()) === realpathSync(cwd);
    } catch {
      return false;
    }
  }

  private async snapshotGitState(cwd: string): Promise<GitSnapshot> {
    if (!(await this.isOwnGitWorktreeRoot(cwd))) {
      const files = new Map<string, CapturedPathSnapshot>();
      collectNonGitEntries(cwd, '', files);
      return {
        isGitRepo: false,
        head: null,
        indexTree: null,
        status: '',
        entries: [],
        trackedPaths: new Set<string>(),
        dirtyFiles: files,
      };
    }

    const [headRes, indexTreeRes, statusRes, lsFilesRes] = await Promise.all([
      this.gitExec(['rev-parse', 'HEAD'], cwd),
      this.gitExec(['write-tree'], cwd),
      this.gitExec(['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], cwd),
      this.gitExec(['ls-files', '-z'], cwd),
    ]);
    const status = statusRes.ok ? statusRes.stdout : '';
    const entries = statusRes.ok ? parsePorcelainZ(status) : [];
    const trackedPaths = new Set<string>(
      lsFilesRes.ok ? lsFilesRes.stdout.split('\0').filter((p) => p !== '') : [],
    );
    const dirtyFiles = new Map<string, CapturedPathSnapshot>();
    for (const entry of entries) {
      dirtyFiles.set(entry.path, capturePathSnapshot(cwd, entry.path));
      if (entry.origPath !== undefined) {
        dirtyFiles.set(entry.origPath, capturePathSnapshot(cwd, entry.origPath));
      }
    }
    return {
      isGitRepo: true,
      head: headRes.ok ? headRes.stdout.trim() : null,
      indexTree: indexTreeRes.ok ? indexTreeRes.stdout.trim() : null,
      status,
      entries,
      trackedPaths,
      dirtyFiles,
    };
  }

  private restoreNonGitDirectory(cwd: string, baseline: GitSnapshot, after: GitSnapshot): void {
    const allowedSymlinks = new Set<string>();
    for (const [relPath, snap] of baseline.dirtyFiles) {
      if (snap.kind === 'symlink') allowedSymlinks.add(relPath);
    }

    for (const relPath of after.dirtyFiles.keys()) {
      if (!baseline.dirtyFiles.has(relPath)) {
        safeRemoveRelPath(cwd, relPath, allowedSymlinks);
      }
    }

    for (const [relPath, snap] of baseline.dirtyFiles) {
      safeRestorePathSnapshot(cwd, relPath, snap, allowedSymlinks);
    }
  }

  private async restoreGitState(
    cwd: string,
    baseline: GitSnapshot,
    after: GitSnapshot,
  ): Promise<void> {
    if (!baseline.isGitRepo || !after.isGitRepo) {
      this.restoreNonGitDirectory(cwd, baseline, after);
      return;
    }
    if (!(await this.isOwnGitWorktreeRoot(cwd))) {
      return;
    }

    const allowedSymlinks = new Set<string>();
    for (const [relPath, snap] of baseline.dirtyFiles) {
      if (snap.kind === 'symlink') allowedSymlinks.add(relPath);
    }

    const cleanAfterEntries = () => {
      for (const entry of after.entries) {
        const pathsToClean =
          entry.origPath !== undefined ? [entry.path, entry.origPath] : [entry.path];
        for (const relPath of pathsToClean) {
          const resolved = resolveSafeRelPath(cwd, relPath);
          if (!resolved) continue;
          cleanIntermediateSymlinkOrNonDir(
            resolved.resolvedCwd,
            resolved.segments,
            allowedSymlinks,
          );
          if (!baseline.trackedPaths.has(relPath) && !baseline.dirtyFiles.has(relPath)) {
            safeRemoveRelPath(cwd, relPath, allowedSymlinks);
          } else if (baseline.trackedPaths.has(relPath) && !baseline.dirtyFiles.has(relPath)) {
            try {
              const st = lstatSync(resolved.absPath);
              if (st.isDirectory()) {
                rmSync(resolved.absPath, { recursive: true, force: true });
              }
            } catch {}
          }
        }
      }
    };

    cleanAfterEntries();

    if (baseline.head !== null && after.head !== baseline.head) {
      await this.gitExec(['reset', '--hard', baseline.head], cwd);
    }
    if (baseline.indexTree !== null) {
      await this.gitExec(['read-tree', '--reset', baseline.indexTree], cwd);
      await this.gitExec(['checkout-index', '-a', '-f'], cwd);
    } else if (baseline.head !== null) {
      await this.gitExec(['checkout', '--', '.'], cwd);
    }

    cleanAfterEntries();

    for (const [relPath, snap] of baseline.dirtyFiles) {
      safeRestorePathSnapshot(cwd, relPath, snap, allowedSymlinks);
    }

    if (baseline.indexTree !== null) {
      await this.gitExec(['read-tree', '--reset', baseline.indexTree], cwd);
    }
  }

  private async createWorktree(name: string | undefined): Promise<
    | {
        readonly ok: true;
        readonly worktreePath: string;
        readonly branch: string;
        readonly baseHead: string;
      }
    | { readonly ok: false; readonly error: string }
  > {
    if (!(await this.isOwnGitWorktreeRoot(this.parentCwd))) {
      return {
        ok: false,
        error: 'Parent workspace is not a git repository root.',
      };
    }
    const headRes = await this.gitExec(['rev-parse', 'HEAD'], this.parentCwd);
    if (!headRes.ok) {
      return {
        ok: false,
        error: headRes.stderr.trim() || 'Parent workspace is not a git repository.',
      };
    }
    const baseHead = headRes.stdout.trim();
    const slug = sanitizeSlug(name);
    const id = slug ? `${slug}-${randomUUID().slice(0, 8)}` : randomUUID().slice(0, 12);
    const branch = `cairn/helper/${id}`;
    const worktreePath = path.join(this.worktreeRoot, id);

    await mkdir(this.worktreeRoot, { recursive: true });
    const addRes = await this.gitExec(
      ['worktree', 'add', '-b', branch, worktreePath, baseHead],
      this.parentCwd,
    );
    if (!addRes.ok) {
      return {
        ok: false,
        error: addRes.stderr.trim() || `Failed to create helper worktree at ${worktreePath}.`,
      };
    }
    return { ok: true, worktreePath, branch, baseHead };
  }

  private async cleanupWorktree(
    worktreePath: string,
    branch: string,
    deleteBranch: boolean,
  ): Promise<void> {
    await this.gitExec(['worktree', 'remove', '--force', worktreePath], this.parentCwd);
    if (deleteBranch) {
      await this.gitExec(['branch', '-D', branch], this.parentCwd);
    }
  }
}

function readOptionalString(
  args: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = readOptionalString(args, key);
  if (value === undefined) throw new Error(`${key} must be a non-empty string`);
  return value;
}

export function buildHelperHostTools(manager: HelperCrewManager): readonly HostToolDefinition[] {
  return [
    {
      name: 'list_helper_options',
      description:
        'List available runtimes and models from 常用模型 that can be spawned as helpers.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      invoke: async () => ({ options: await manager.listHelperOptions() }),
    },
    {
      name: 'call_helper',
      description: 'Spawn a depth-1 helper agent on this runner to handle a focused subtask.',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', minLength: 1 },
          task: { type: 'string', minLength: 1 },
          name: { type: 'string', minLength: 1 },
          model: { type: 'string', minLength: 1 },
          effort: { type: 'string', minLength: 1 },
          workspaceMode: { type: 'string', enum: ['shared', 'worktree'] },
        },
        required: ['runtime', 'task'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const runtime = readRequiredString(args, 'runtime');
        const task = readRequiredString(args, 'task');
        const name = readOptionalString(args, 'name');
        const model = readOptionalString(args, 'model');
        const effort = readOptionalString(args, 'effort');
        const rawMode = args.workspaceMode;
        const workspaceMode: HelperWorkspaceMode | undefined =
          rawMode === 'shared' || rawMode === 'worktree' ? rawMode : undefined;
        return await manager.callHelper({
          runtime,
          task,
          ...(name !== undefined ? { name } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(workspaceMode !== undefined ? { workspaceMode } : {}),
        });
      },
    },
    {
      name: 'wait_helpers',
      description:
        'Wait synchronously for spawned helper(s) to finish and collect their text, outcome, sharedWrite, branch, headSha, and diffstat.',
      inputSchema: {
        type: 'object',
        properties: {
          helperIds: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          timeoutMs: { type: 'integer', minimum: 0, maximum: 600_000 },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const helperIds = Array.isArray(args.helperIds)
          ? args.helperIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
          : undefined;
        const timeoutMs =
          typeof args.timeoutMs === 'number' &&
          Number.isFinite(args.timeoutMs) &&
          args.timeoutMs >= 0
            ? Math.min(600_000, args.timeoutMs)
            : undefined;
        return await manager.waitHelpers(helperIds, timeoutMs);
      },
    },
    {
      name: 'send_helper',
      description: 'Send a follow-up, steer, or queued message to an existing helper.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          message: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['followup', 'steer', 'queue'] },
        },
        required: ['helperId', 'message'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const helperId = readRequiredString(args, 'helperId');
        const message = readRequiredString(args, 'message');
        const rawMode = args.mode;
        const mode: HelperSendMode =
          rawMode === 'followup' || rawMode === 'steer' || rawMode === 'queue'
            ? rawMode
            : 'followup';
        return await manager.sendHelper(helperId, message, mode);
      },
    },
    {
      name: 'answer_helper',
      description: 'Answer a pending question from a helper so it can continue.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          answer: { type: 'string', minLength: 1 },
        },
        required: ['helperId', 'answer'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.answerHelper(
          readRequiredString(args, 'helperId'),
          readRequiredString(args, 'answer'),
        ),
    },
    {
      name: 'merge_helper',
      description: 'Merge a worktree helper branch cleanly into the parent Worker worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          cleanup: { type: 'boolean' },
        },
        required: ['helperId'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.mergeHelper(readRequiredString(args, 'helperId'), args.cleanup === true),
    },
    {
      name: 'stop_helper',
      description: 'Interrupt and close a running helper, optionally removing its worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          cleanupWorktree: { type: 'boolean' },
        },
        required: ['helperId'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.stopHelper(
          readRequiredString(args, 'helperId'),
          args.cleanupWorktree === true,
        ),
    },
    {
      name: 'list_helpers',
      description: 'List all helpers spawned by this Worker session and their current state.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      invoke: () => ({ helpers: manager.listHelpers() }),
    },
  ];
}
