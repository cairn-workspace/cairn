import path from 'node:path';
import {
  createOarHarnessRegistry,
  createSubagents,
  type HostToolDefinition,
} from '@cairn/oar-runtime';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { resolveHelperRuntimeEnv } from './helper-crew/account-inheritance.js';
import { defaultGitExec, SharedBaselineTracker } from './helper-crew/git-workspace.js';
import { buildHelperHostTools as buildHelperHostToolsFromTarget } from './helper-crew/host-tools.js';
import { callHelperImpl } from './helper-crew/launch.js';
import {
  normalizeHelperTarget,
  wrapRuntimesForReadOnlyHelpers,
} from './helper-crew/readonly-runtime.js';
import { closeAllImpl, mergeHelperImpl, stopHelperImpl } from './helper-crew/reclaim.js';
import {
  answerHelperImpl,
  handleSubagentReportImpl,
  listHelpersImpl,
  sendHelperImpl,
  waitHelpersImpl,
} from './helper-crew/status-sync.js';
import {
  type AdmitHelperFn,
  type AnswerHelperResult,
  type CallHelperInput,
  type CallHelperResult,
  DEFAULT_WAIT_HELPERS_TIMEOUT_MS,
  type GitExec,
  type GitSnapshot,
  type HelperCrewContext,
  type HelperCrewManagerOptions,
  type HelperCrewTransport,
  type HelperOptionItem,
  type HelperReportPayload,
  type HelperSendMode,
  type HelperSubagent,
  type HelperSubagentReport,
  type HelperSubagents,
  type HelperSummary,
  MAX_HELPER_DEPTH,
  type MergeHelperResult,
  type SendHelperResult,
  type StopHelperResult,
  type TrackedHelper,
  type WaitHelpersResult,
} from './helper-crew/types.js';

export type {
  AnswerHelperResult,
  CallHelperInput,
  CallHelperResult,
  GitExec,
  HelperCrewManagerOptions,
  HelperOptionItem,
  HelperReportPayload,
  HelperSendMode,
  HelperSpawnOptions,
  HelperSubagent,
  HelperSubagentInfo,
  HelperSubagentReport,
  HelperSubagents,
  HelperSummary,
  MergeHelperResult,
  SendHelperResult,
  StopHelperResult,
  WaitHelpersResult,
} from './helper-crew/types.js';

export class HelperCrewManager {
  readonly parentSessionId: string;
  readonly parentCwd: string;
  readonly machineId?: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly worktreeRoot: string;

  private readonly staticOptions?: readonly HelperOptionItem[];
  private readonly runtimesRegistry: NonNullable<
    HelperCrewManagerOptions['subagentsOptions']
  >['runtimes'];
  private readonly listOptionsCallback?: () =>
    | Promise<readonly HelperOptionItem[]>
    | readonly HelperOptionItem[];
  private readonly ctx: HelperCrewContext;
  private reportQueue: Promise<void> = Promise.resolve();

  constructor(options: HelperCrewManagerOptions) {
    this.parentSessionId = options.parentSessionId;
    this.parentCwd = options.parentCwd;
    this.depth = options.depth ?? 0;
    this.maxDepth = Math.min(options.maxDepth ?? MAX_HELPER_DEPTH, MAX_HELPER_DEPTH);
    this.worktreeRoot =
      options.worktreeRoot ?? path.resolve(options.parentCwd, '..', WORKSPACE_MARKERS.helpersDir);
    const gitExec: GitExec = options.gitExec ?? defaultGitExec;

    if (options.machineId !== undefined) this.machineId = options.machineId;
    if (options.helperOptions !== undefined) this.staticOptions = options.helperOptions;
    if (options.listOptions !== undefined) this.listOptionsCallback = options.listOptions;

    const helperMcpCleanups: Array<() => Promise<void> | void> = [];
    const accounts = options.accounts;
    const effectiveEnvForRuntime =
      options.envForRuntime ??
      (accounts !== undefined
        ? (runtimeId: string) =>
            resolveHelperRuntimeEnv({
              accounts,
              helperRuntime: runtimeId,
              parentRuntime: options.parentRuntime,
              parentAccountId: options.parentAccountId,
            })?.env
        : undefined);
    const resolvedRuntimes = options.subagentsOptions?.runtimes ?? createOarHarnessRegistry();
    this.runtimesRegistry = resolvedRuntimes;
    const subagents: HelperSubagents = options.createSubagents
      ? options.createSubagents()
      : createSubagents({
          maxDepth: MAX_HELPER_DEPTH,
          maxRunning: Number.MAX_SAFE_INTEGER,
          ...options.subagentsOptions,
          runtimes: wrapRuntimesForReadOnlyHelpers(
            resolvedRuntimes,
            effectiveEnvForRuntime,
            this.depth < this.maxDepth ? options.helperMcp : undefined,
            (cleanup) => {
              helperMcpCleanups.push(cleanup);
            },
          ),
        });

    const baselineTracker = new SharedBaselineTracker(gitExec, this.parentCwd);
    const helpers = new Map<string, TrackedHelper>();
    const reportWaiters = new Set<() => void>();

    const notifyReportWaiters = () => {
      for (const waiter of reportWaiters) {
        waiter();
      }
    };

    const enqueueReport = (report: HelperSubagentReport): void => {
      this.reportQueue = this.reportQueue
        .then(() => handleSubagentReportImpl(this.ctx, report))
        .catch((error) => {
          options.onError?.(error);
        })
        .finally(() => {
          notifyReportWaiters();
        });
    };

    const unsubscribeReport = subagents.onReport((report) => {
      enqueueReport(report);
    });

    const transport: HelperCrewTransport | undefined = options.transport;
    const admitHelperCallback: AdmitHelperFn | undefined = options.admitHelper;
    const onReportCallback: ((report: HelperReportPayload) => Promise<void> | void) | undefined =
      options.onReport;

    this.ctx = {
      parentSessionId: this.parentSessionId,
      parentCwd: this.parentCwd,
      ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
      depth: this.depth,
      maxDepth: this.maxDepth,
      worktreeRoot: this.worktreeRoot,
      subagents,
      gitExec,
      ...(transport !== undefined ? { transport } : {}),
      ...(admitHelperCallback !== undefined ? { admitHelperCallback } : {}),
      ...(options.registerHelper !== undefined
        ? { registerHelperCallback: options.registerHelper }
        : {}),
      ...(options.waitHelperSlot !== undefined
        ? { waitHelperSlotCallback: options.waitHelperSlot }
        : {}),
      ...(options.reportHelperStatus !== undefined
        ? { reportHelperStatusCallback: options.reportHelperStatus }
        : {}),
      ...(options.uploadHelper !== undefined ? { uploadHelperCallback: options.uploadHelper } : {}),
      ...(onReportCallback !== undefined ? { onReportCallback } : {}),
      ...(options.onError !== undefined ? { onErrorCallback: options.onError } : {}),
      helpers,
      helperMcpCleanups,
      agentIdToHelperId: new Map<string, string>(),
      earlyReports: new Map<string, HelperSubagentReport[]>(),
      reportWaiters,
      nextQueuedId: 1,
      closed: false,
      unsubscribeReport,
      acquireSharedBaseline: (): Promise<GitSnapshot> => baselineTracker.acquire(),
      releaseSharedBaseline: (restoreIfChanged: boolean): Promise<boolean> =>
        baselineTracker.release(restoreIfChanged),
      enqueueReport,
      notifyReportWaiters,
      flushReports: () => this.flushReports(),
      stopHelper: (helperId: string, cleanupWorktree?: boolean) =>
        this.stopHelper(helperId, cleanupWorktree),
      agentFor: (helperId: string): HelperSubagent | undefined => {
        const record = helpers.get(helperId);
        return subagents.get(record?.agentId ?? helperId);
      },
    };
  }

  async flushReports(): Promise<void> {
    await this.reportQueue;
  }

  async listHelperOptions(): Promise<readonly HelperOptionItem[]> {
    const raw = this.listOptionsCallback
      ? await this.listOptionsCallback()
      : this.ctx.transport?.listHelperOptions
        ? await this.ctx.transport.listHelperOptions({
            parentSessionId: this.parentSessionId,
            ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
          })
        : (this.staticOptions ?? []);
    const registry = this.runtimesRegistry;
    if (registry === undefined) return raw;
    const merged = new Map<string, { available?: boolean; models: string[] }>();
    for (const item of raw) {
      const normalizedRuntime = normalizeHelperTarget(item.runtime, item.models?.[0]).runtime;
      if (registry.get(normalizedRuntime) === undefined) continue;
      const existing = merged.get(normalizedRuntime);
      if (existing === undefined) {
        merged.set(normalizedRuntime, {
          available: item.available,
          models: [...(item.models ?? [])],
        });
      } else {
        if (item.available !== undefined) {
          existing.available = existing.available === true || item.available;
        }
        for (const model of item.models ?? []) {
          if (!existing.models.includes(model)) existing.models.push(model);
        }
      }
    }
    return [...merged.entries()].map(([runtime, entry]) => ({
      runtime,
      ...(entry.available !== undefined ? { available: entry.available } : {}),
      ...(entry.models.length > 0 ? { models: entry.models } : {}),
    }));
  }

  async callHelper(input: CallHelperInput): Promise<CallHelperResult> {
    return await callHelperImpl(this.ctx, input);
  }

  async sendHelper(
    helperId: string,
    message: string,
    mode: HelperSendMode = 'followup',
  ): Promise<SendHelperResult> {
    return await sendHelperImpl(this.ctx, helperId, message, mode);
  }

  markPendingQuestion(helperId: string, question: string): void {
    const record = this.ctx.helpers.get(helperId);
    if (record) record.pendingQuestion = question;
  }

  async answerHelper(helperId: string, answer: string): Promise<AnswerHelperResult> {
    return await answerHelperImpl(this.ctx, helperId, answer);
  }

  async waitHelpers(
    helperIds?: readonly string[],
    timeoutMs = DEFAULT_WAIT_HELPERS_TIMEOUT_MS,
  ): Promise<WaitHelpersResult> {
    return await waitHelpersImpl(this.ctx, helperIds, timeoutMs);
  }

  async mergeHelper(helperId: string, cleanup = false): Promise<MergeHelperResult> {
    return await mergeHelperImpl(this.ctx, helperId, cleanup);
  }

  async stopHelper(helperId: string, cleanupWorktree = false): Promise<StopHelperResult> {
    return await stopHelperImpl(this.ctx, helperId, cleanupWorktree);
  }

  listHelpers(): readonly HelperSummary[] {
    return listHelpersImpl(this.ctx);
  }

  async closeAll(): Promise<void> {
    await closeAllImpl(this.ctx);
  }
}

export function buildHelperHostTools(manager: HelperCrewManager): readonly HostToolDefinition[] {
  return buildHelperHostToolsFromTarget(manager);
}
