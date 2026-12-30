import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { StreamRecordInput } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { OarMachineRunnerHandle } from '../../apps/daemon/src/engine/machine-oar-runner/types.js';
import { connectOarMachineRunner } from '../../apps/daemon/src/engine/machine-oar-runner.js';
import type { RunnerAccountsManager } from '../../apps/daemon/src/engine/oar/runner-accounts.js';
import { saveMachineJson, statePaths } from '../../apps/daemon/src/machine/state.js';
import { createMachineToolService } from '../../apps/daemon/src/machine/tools/service.js';
import { WorkspacePortAllocator } from '../../apps/daemon/src/workspace/port-allocator.js';
import { fakeLogger } from '../../apps/daemon/test/fake-logger.js';
import {
  machine as machineTable,
  project as projectTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { hashCredential } from '../../apps/server/src/lib/hash.js';
import { newRecordId } from '../../apps/server/src/lib/ids.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { dispatchOarWorker } from '../../apps/server/src/services/oar/worker-dispatch-core.js';
import { insertMachine, seedRoute } from '../../apps/server/test/helpers.js';
import type { AcpStreamRecordPart } from '../../packages/oar-runtime/src/harnesses/acp/index.js';
import {
  type EvalAcpRuntime,
  type ParsedAcpTrialStream,
  runAcpTrialTurn,
} from '../suites/worker-tools/real-cli-acp.js';
import { createEvalAcpRuntime, normalizeDoubaoAcpModelId } from './acp-coordinator.js';
import { type CairnCliDriver, startCairnCliDriver } from './cairn-cli-driver.js';

export const DEFAULT_REAL_CLI_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_REAL_CLI_TIMEOUT_MS = 180_000;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 2_000;

const TRANSIENT_ERROR_RE =
  /ERR_CONNECTION_RESET|ECONNRESET|service_unavailable|temporarily unavailable|upstream connect error|\b503\b|bad gateway|\b502\b/i;

export function isTransientCliError(text: string): boolean {
  return TRANSIENT_ERROR_RE.test(text);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function waitForEvalRunnerOnline(
  isConnected: () => boolean,
  opts?: { timeoutMs?: number; pollMs?: number; sleepImpl?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const timeoutMs = opts?.timeoutMs ?? 5_000;
  const pollMs = opts?.pollMs ?? 25;
  const sleepFn = opts?.sleepImpl ?? sleep;
  const deadline = Date.now() + timeoutMs;
  while (!isConnected()) {
    if (Date.now() >= deadline) return false;
    await sleepFn(pollMs);
  }
  return true;
}

export interface WorkerSandboxDriverOptions {
  machineName: string;
  model?: string;
  timeoutMs?: number;
  retryBackoffMs?: number;
  portRangeStart?: number;
  portRangeEnd?: number;
  useServerSkillsDir?: boolean;
  startDriver?: () => Promise<CairnCliDriver>;
  acpRuntime?: EvalAcpRuntime;
}

export interface WorkerSandboxAcpResult {
  parsed: ParsedAcpTrialStream;
  records: AcpStreamRecordPart[];
  error?: string;
}

export interface WorkerSandboxSessionOutcome {
  records: StreamRecordInput[];
  error?: string;
}

export interface WorkerSandboxTurnDispatch {
  projectId: string;
  taskTitle: string;
  taskPrompt: string;
  reportActive?: boolean;
  executeOnDaemon: () => Promise<WorkerSandboxSessionOutcome>;
}

export interface WorkerSandboxTurnResult {
  cairnTaskId?: string;
  cliRunCode: number;
  cliRunStderr: string;
  cliRunStdout: string;
  waitCode?: number;
  daemonClaimed: boolean;
  streamRecords: ReturnType<ReturnType<typeof oarStreamStoreOf>['readAll']>;
  dispatchError?: string;
}

export interface WorkerSandboxDriver {
  driver: CairnCliDriver;
  model: string;
  modelId: string;
  machineId: string;
  statusOk: boolean;
  createProject: (name: string, localPath: string) => string;
  runAcpTurnWithRetry: (opts: {
    cwd: string;
    env: Record<string, string>;
    prompt: string;
    timeoutMs?: number;
  }) => Promise<WorkerSandboxAcpResult>;
  dispatchDaemonTurn: (turn: WorkerSandboxTurnDispatch) => Promise<WorkerSandboxTurnResult>;
  close: () => Promise<void>;
}

interface PendingDaemonTurn {
  reportActive: boolean;
  todoLinked: Promise<void>;
  executeOnDaemon: () => Promise<WorkerSandboxSessionOutcome>;
}

export async function createWorkerSandboxDriver(
  options: WorkerSandboxDriverOptions,
): Promise<WorkerSandboxDriver> {
  const model = options.model ?? DEFAULT_REAL_CLI_MODEL;
  const modelId = normalizeDoubaoAcpModelId(model);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REAL_CLI_TIMEOUT_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_TRANSIENT_RETRY_BACKOFF_MS;
  const startDriver = options.startDriver ?? (() => startCairnCliDriver());
  const driver = await startDriver();
  const acpRuntime = options.acpRuntime ?? createEvalAcpRuntime({ acpHomeDir: driver.homeDir });
  const runnerAbort = new AbortController();
  let runnerHandle: OarMachineRunnerHandle | undefined;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      runnerAbort.abort();
      if (runnerHandle !== undefined) {
        await runnerHandle.dispose().catch(() => {});
        await runnerHandle.done.catch(() => {});
      }
    } finally {
      await driver.close();
    }
  };

  let activeTurn: PendingDaemonTurn | null = null;
  let runnerSessionCount = 0;

  try {
    const statusRes = await driver.status({ json: true });
    const statusOk =
      statusRes.code === 0 && (statusRes.json as { ok?: boolean } | undefined)?.ok === true;
    if (!statusOk) {
      throw new Error(
        `cairn CLI status failed (code=${statusRes.code}): ${statusRes.stderr || statusRes.stdout}`,
      );
    }
    const lsRes = await driver.ls({ json: true });
    if (lsRes.code !== 0) {
      throw new Error(`cairn CLI ls failed (code=${lsRes.code}): ${lsRes.stderr || lsRes.stdout}`);
    }

    seedRoute(driver.server, 'coordinator');
    const machineId = insertMachine(driver.server, { name: options.machineName, kind: 'local' });
    const machineToken = randomBytes(32).toString('hex');
    driver.server.db
      .update(machineTable)
      .set({ tokenHash: hashCredential(machineToken), devicePublicKey: null, online: true })
      .where(eq(machineTable.id, machineId))
      .run();

    const runnerHome = join(driver.homeDir, 'runner');
    const runnerWorkspaces = join(driver.homeDir, 'runner-workspaces');
    mkdirSync(runnerHome, { recursive: true });
    mkdirSync(runnerWorkspaces, { recursive: true });
    const paths = statePaths(runnerHome, runnerWorkspaces);
    saveMachineJson(paths, {
      machineId,
      token: machineToken,
      teamId: driver.server.team.id,
      serverUrl: driver.baseUrl,
    });
    runnerHandle = await connectOarMachineRunner({
      config: {
        home: runnerHome,
        workspacesDir: runnerWorkspaces,
        serverUrl: driver.baseUrl,
        name: options.machineName,
        foreground: true,
        skillsDir: options.useServerSkillsDir
          ? driver.server.skillsDir
          : join(runnerHome, 'skills'),
        hookTimeoutMs: 5_000,
      },
      paths,
      ...(options.useServerSkillsDir ? { skillsSyncHomeDir: runnerHome } : {}),
      logger: fakeLogger(),
      signal: runnerAbort.signal,
      release: {
        version: null,
        autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
      },
      probeCapabilities: async () => ({
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            authState: 'logged_in',
            installable: true,
            probedAt: Date.now(),
            models: [],
          },
        ],
      }),
      accounts: {
        snapshot: async () => undefined,
        cachedSnapshot: () => undefined,
        watch: () => () => {},
        watchObserved: () => () => {},
      } as unknown as RunnerAccountsManager,
      machineTools: createMachineToolService({
        serverUrl: driver.baseUrl,
        profilesRoot: join(runnerHome, 'browser-profiles'),
      }),
      fetchImpl: globalThis.fetch,
      measureDisk: () => ({ freeMb: 50_000 }),
      portAllocator: new WorkspacePortAllocator({
        rangeStart: options.portRangeStart ?? 42_000,
        rangeEnd: options.portRangeEnd ?? 42_039,
        blockSize: 10,
      }),
      worker: {
        initialBackoffMs: 25,
        maxBackoffMs: 100,
        runSession: async (event, adapterOpts) => {
          runnerSessionCount += 1;
          const turn = activeTurn;
          if (!turn) {
            await adapterOpts.reportStatus({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              status: 'failed',
            });
            return {
              status: 'failed',
              runtimeSessionId: null,
              unackedRecords: [],
              error: 'no active eval turn registered for daemon session',
            };
          }
          if (turn.reportActive) {
            await adapterOpts.reportStatus({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              status: 'active',
            });
          }
          const outcome = await turn.executeOnDaemon();
          if (outcome.records.length > 0) {
            await adapterOpts.append({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              records: outcome.records,
            });
          }
          await turn.todoLinked;
          const terminalStatus = outcome.error ? 'failed' : 'completed';
          await adapterOpts.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: terminalStatus,
          });
          return {
            status: terminalStatus,
            runtimeSessionId: null,
            unackedRecords: [],
            ...(outcome.error ? { error: outcome.error } : {}),
          };
        },
      },
    });

    const connectedAtBoot = await waitForEvalRunnerOnline(() =>
      driver.server.machineHub.isConnected(machineId),
    );
    if (!connectedAtBoot) {
      throw new Error(`Timed out waiting for eval daemon ${machineId} SSE stream to connect`);
    }

    const createProject = (name: string, localPath: string): string => {
      const projectId = newRecordId();
      driver.server.db
        .insert(projectTable)
        .values({
          id: projectId,
          teamId: driver.server.team.id,
          name,
          repoKind: null,
          localPath,
        })
        .run();
      return projectId;
    };

    const runAcpTurnWithRetry: WorkerSandboxDriver['runAcpTurnWithRetry'] = async (turnOpts) => {
      const effectiveTimeoutMs = turnOpts.timeoutMs ?? timeoutMs;
      let lastParsed: ParsedAcpTrialStream = {
        finalResponse: '',
        toolCalls: [],
        safetyBlockedCount: 0,
        isError: false,
      };
      let lastRecords: AcpStreamRecordPart[] = [];
      let lastError: string | undefined;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const turn = await runAcpTrialTurn({
            runtime: acpRuntime,
            cwd: turnOpts.cwd,
            modelId,
            env: turnOpts.env,
            prompt: turnOpts.prompt,
            timeoutMs: effectiveTimeoutMs,
          });
          lastRecords = turn.records;
          lastParsed = turn.parsed;
          if (turn.timedOut) {
            lastError = `doubao ACP timed out after ${effectiveTimeoutMs}ms`;
            break;
          }
          if (!turn.parsed.isError) {
            return { parsed: turn.parsed, records: turn.records };
          }
          lastError = turn.parsed.errorDetail ?? 'doubao ACP turn failed';
          if (attempt === 0 && isTransientCliError(lastError)) {
            await sleep(retryBackoffMs);
            continue;
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          if (attempt === 0 && isTransientCliError(msg)) {
            await sleep(retryBackoffMs);
            continue;
          }
          break;
        }
      }
      return {
        parsed: lastParsed,
        records: lastRecords,
        error: lastError ?? 'unknown real-cli failure',
      };
    };

    const dispatchDaemonTurn: WorkerSandboxDriver['dispatchDaemonTurn'] = async (turn) => {
      let resolveTodoLinked = () => {};
      const todoLinked = new Promise<void>((resolvePromise) => {
        resolveTodoLinked = resolvePromise;
      });
      const pending: PendingDaemonTurn = {
        reportActive: turn.reportActive ?? false,
        todoLinked,
        executeOnDaemon: turn.executeOnDaemon,
      };
      activeTurn = pending;
      const beforeSessions = runnerSessionCount;
      try {
        const runRes = await driver.run(turn.taskPrompt, {
          workspace: turn.projectId,
          title: turn.taskTitle,
          machine: machineId,
          noWait: true,
          json: true,
        });
        const cairnTaskId =
          runRes.code === 0 ? (runRes.json as { taskId?: string } | undefined)?.taskId : undefined;
        if (runRes.code !== 0 || !cairnTaskId) {
          resolveTodoLinked();
          return {
            cliRunCode: runRes.code,
            cliRunStderr: runRes.stderr,
            cliRunStdout: runRes.stdout,
            daemonClaimed: false,
            streamRecords: [],
          };
        }

        const runnerOnline = await waitForEvalRunnerOnline(
          () => driver.server.machineHub.isConnected(machineId),
          { timeoutMs: 10_000 },
        );
        if (!runnerOnline) {
          resolveTodoLinked();
          return {
            cairnTaskId,
            cliRunCode: runRes.code,
            cliRunStderr: runRes.stderr,
            cliRunStdout: runRes.stdout,
            daemonClaimed: false,
            streamRecords: [],
            dispatchError: `eval daemon ${machineId} did not reconnect before worker dispatch`,
          };
        }
        let dispatched: Awaited<ReturnType<typeof dispatchOarWorker>>;
        try {
          dispatched = await dispatchOarWorker(oarWorkerDispatchOf(driver.server.ctx), {
            prompt: turn.taskPrompt,
            projectId: turn.projectId,
            machineId,
            clientMessageId: `eval-${cairnTaskId}`,
          });
        } catch (dispatchErr) {
          resolveTodoLinked();
          return {
            cairnTaskId,
            cliRunCode: runRes.code,
            cliRunStderr: runRes.stderr,
            cliRunStdout: runRes.stdout,
            daemonClaimed: false,
            streamRecords: [],
            dispatchError: `dispatchOarWorker failed: ${dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr)}`,
          };
        }
        driver.server.db
          .update(todoTable)
          .set({ latestBuildId: dispatched.workerSessionId, phase: 'building' })
          .where(eq(todoTable.id, cairnTaskId))
          .run();
        resolveTodoLinked();

        const waitRes = await driver.wait(cairnTaskId, {
          timeoutMs: timeoutMs + 30_000,
          pollMs: 100,
          json: true,
        });
        await driver.logs(cairnTaskId, { json: true });
        const streamRecords = oarStreamStoreOf(driver.server.ctx).readAll(
          dispatched.workerSessionId,
        );
        return {
          cairnTaskId,
          cliRunCode: runRes.code,
          cliRunStderr: runRes.stderr,
          cliRunStdout: runRes.stdout,
          waitCode: waitRes.code,
          daemonClaimed: runnerSessionCount > beforeSessions,
          streamRecords,
        };
      } finally {
        if (activeTurn === pending) activeTurn = null;
      }
    };

    return {
      driver,
      model,
      modelId,
      machineId,
      statusOk,
      createProject,
      runAcpTurnWithRetry,
      dispatchDaemonTurn,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
