import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createSubagents, type SpawnOptions, type SubagentsOptions } from '@botiverse/oar/agents';
import type { HostToolDefinition } from '@cairn/oar-runtime';

export const MAX_HELPER_DEPTH = 1;

export const HELPER_HOST_TOOL_NAMES = [
  'list_helper_options',
  'call_helper',
  'send_helper',
  'answer_helper',
  'merge_helper',
  'stop_helper',
  'list_helpers',
] as const;

export type HelperWorkspaceMode = 'shared' | 'worktree';
export type HelperSendMode = 'followup' | 'steer' | 'queue';

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type GitExec = (args: readonly string[], cwd: string) => Promise<GitExecResult>;

export interface GitSnapshot {
  readonly head: string | null;
  readonly status: string;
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
  readonly session?: { readonly id?: string };
  info(): HelperSubagentInfo;
  send(message: string, mode?: HelperSendMode): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): Promise<void>;
}

export type HelperSpawnResult =
  | { readonly kind: 'spawned'; readonly agent: HelperSubagent }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string };

export interface HelperSubagents {
  spawn(options: SpawnOptions): Promise<HelperSpawnResult>;
  get(id: string): HelperSubagent | undefined;
  list(): readonly HelperSubagentInfo[];
  onReport(handler: (report: HelperSubagentReport) => void): () => void;
  close(): Promise<void>;
}

export interface HelperOptionItem {
  readonly runtime: string;
  readonly label?: string;
  readonly models?: readonly string[];
  readonly profiles?: readonly string[];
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
  readonly profile?: string;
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
  readonly onReport?: (report: HelperReportPayload) => Promise<void> | void;
  readonly onError?: (error: unknown) => void;
  readonly subagentsOptions?: SubagentsOptions;
  readonly createSubagents?: () => HelperSubagents;
  readonly gitExec?: GitExec;
}

interface TrackedHelper {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  sessionId: string;
  state: string;
  turns: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly cwd: string;
  readonly branch?: string;
  readonly worktreePath?: string;
  readonly baseHead?: string;
  baselineSnapshot?: GitSnapshot;
  sharedWrite: boolean;
  pendingQuestion?: string;
  worktreeCleaned: boolean;
}

export async function defaultGitExec(args: readonly string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile('git', [...args], { cwd, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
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
    });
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
  private readonly onReportCallback?: (report: HelperReportPayload) => Promise<void> | void;
  private readonly onErrorCallback?: (error: unknown) => void;
  private readonly helpers = new Map<string, TrackedHelper>();
  private readonly unsubscribeReport: () => void;
  private reportQueue: Promise<void> = Promise.resolve();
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
    if (options.onReport !== undefined) this.onReportCallback = options.onReport;
    if (options.onError !== undefined) this.onErrorCallback = options.onError;

    this.subagents = options.createSubagents
      ? options.createSubagents()
      : createSubagents({ maxDepth: MAX_HELPER_DEPTH, ...options.subagentsOptions });

    this.unsubscribeReport = this.subagents.onReport((report) => {
      this.reportQueue = this.reportQueue
        .then(() => this.handleSubagentReport(report))
        .catch((error) => {
          this.onErrorCallback?.(error);
        });
    });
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
    let targetCwd = this.parentCwd;
    let branch: string | undefined;
    let worktreePath: string | undefined;
    let baseHead: string | undefined;
    let baselineSnapshot: GitSnapshot | undefined;

    if (workspaceMode === 'shared') {
      baselineSnapshot = await this.snapshotGitState(this.parentCwd);
    } else {
      const created = await this.createWorktree(input.name);
      if (!created.ok) {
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

    const spawnOptions: SpawnOptions = {
      runtime: input.runtime,
      task: input.task,
      cwd: targetCwd,
      env: {
        CAIRN_HELPER_DEPTH: String(this.depth + 1),
        CAIRN_PARENT_SESSION_ID: this.parentSessionId,
        ...(input.profile !== undefined ? { CAIRN_HELPER_PROFILE: input.profile } : {}),
      },
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    };

    let spawnResult: HelperSpawnResult;
    try {
      spawnResult = await this.subagents.spawn(spawnOptions);
    } catch (error) {
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      throw error;
    }

    if (spawnResult.kind === 'refused') {
      if (worktreePath && branch) await this.cleanupWorktree(worktreePath, branch, true);
      return {
        ok: false,
        refused: true,
        code: spawnResult.code,
        reason: spawnResult.reason,
      };
    }

    const agent = spawnResult.agent;
    const info = agent.info();
    const sessionId = info.sessionId ?? agent.session?.id ?? agent.id;
    const state = info.state ?? 'running';
    const name = input.name ?? agent.name ?? info.name;

    this.helpers.set(agent.id, {
      id: agent.id,
      runtime: agent.runtime,
      sessionId,
      state,
      turns: info.turns ?? 0,
      workspaceMode,
      cwd: targetCwd,
      sharedWrite: false,
      worktreeCleaned: false,
      ...(name !== undefined ? { name } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(baseHead !== undefined ? { baseHead } : {}),
      ...(baselineSnapshot !== undefined ? { baselineSnapshot } : {}),
    });

    return {
      ok: true,
      helperId: agent.id,
      sessionId,
      state,
      workspaceMode,
      ...(branch !== undefined ? { branch } : {}),
    };
  }

  async sendHelper(
    helperId: string,
    message: string,
    mode: HelperSendMode = 'followup',
  ): Promise<SendHelperResult> {
    const agent = this.subagents.get(helperId);
    const record = this.helpers.get(helperId);
    if (!agent || !record) {
      return { ok: false, helperId, mode, error: `Unknown helper: ${helperId}` };
    }
    if (record.workspaceMode === 'shared') {
      record.baselineSnapshot = await this.snapshotGitState(this.parentCwd);
    }
    record.state = 'running';
    const result = await agent.send(message, mode);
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
    delete record.pendingQuestion;
    if (record.workspaceMode === 'shared') {
      record.baselineSnapshot = await this.snapshotGitState(this.parentCwd);
    }
    record.state = 'running';
    const result = await agent.send(answer, 'followup');
    return { ok: true, helperId, answered: true, result };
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
    const agent = this.subagents.get(helperId);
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
      record.state = 'stopped';
      delete record.pendingQuestion;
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
    return { ok: true, helperId, stopped: true, cleanedUp };
  }

  listHelpers(): readonly HelperSummary[] {
    const liveById = new Map<string, HelperSubagentInfo>();
    for (const info of this.subagents.list()) liveById.set(info.id, info);

    const result: HelperSummary[] = [];
    for (const record of this.helpers.values()) {
      const live = liveById.get(record.id);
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
    await this.subagents.close();
    for (const record of this.helpers.values()) {
      record.state = 'stopped';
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
  }

  private async handleSubagentReport(report: HelperSubagentReport): Promise<void> {
    const record = this.helpers.get(report.id);
    let sharedWrite = false;
    let branch: string | undefined;
    let headSha: string | undefined;
    let diffstat: string | undefined;

    if (record) {
      record.turns = Math.max(record.turns, report.turn);
      record.sessionId = report.sessionId;
      if (record.state !== 'stopped') record.state = 'idle';

      if (record.workspaceMode === 'shared' && record.baselineSnapshot) {
        const after = await this.snapshotGitState(this.parentCwd);
        if (
          after.head !== record.baselineSnapshot.head ||
          after.status !== record.baselineSnapshot.status
        ) {
          record.sharedWrite = true;
          sharedWrite = true;
        }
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
      workspaceMode: record?.workspaceMode ?? 'shared',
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

  private async snapshotGitState(cwd: string): Promise<GitSnapshot> {
    const [headRes, statusRes] = await Promise.all([
      this.gitExec(['rev-parse', 'HEAD'], cwd),
      this.gitExec(['status', '--porcelain'], cwd),
    ]);
    return {
      head: headRes.ok ? headRes.stdout.trim() : null,
      status: statusRes.ok ? statusRes.stdout : '',
    };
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

/** Build the 7 Worker-only Helper HostTools. Never attach these to a Helper session. */
export function buildHelperHostTools(manager: HelperCrewManager): readonly HostToolDefinition[] {
  return [
    {
      name: 'list_helper_options',
      description: 'List available runtimes and profiles that can be spawned as helpers.',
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
          profile: { type: 'string', minLength: 1 },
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
        const profile = readOptionalString(args, 'profile');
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
          ...(profile !== undefined ? { profile } : {}),
        });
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
