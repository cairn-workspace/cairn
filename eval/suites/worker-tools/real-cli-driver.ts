import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { StreamRecordInput } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { OarMachineRunnerHandle } from '../../../apps/daemon/src/machine-oar-runner/types.js';
import { connectOarMachineRunner } from '../../../apps/daemon/src/machine-oar-runner.js';
import { createMachineToolService } from '../../../apps/daemon/src/machine-tools/service.js';
import type { RunnerAccountsManager } from '../../../apps/daemon/src/runtime/oar/runner-accounts.js';
import { saveMachineJson, statePaths } from '../../../apps/daemon/src/state.js';
import { WorkspacePortAllocator } from '../../../apps/daemon/src/workspace-port-allocator.js';
import { fakeLogger } from '../../../apps/daemon/test/fake-logger.js';
import {
  machine as machineTable,
  project,
  todo as todoTable,
} from '../../../apps/server/src/db/schema.js';
import { hashCredential } from '../../../apps/server/src/lib/hash.js';
import { newRecordId } from '../../../apps/server/src/lib/ids.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { dispatchOarWorker } from '../../../apps/server/src/services/oar/worker-dispatch-core.js';
import { insertMachine, seedRoute } from '../../../apps/server/test/helpers.js';
import type { AcpStreamRecordPart } from '../../../packages/oar-runtime/src/acp/index.js';
import { createEvalAcpRuntime, normalizeDoubaoAcpModelId } from '../../harness/acp-coordinator.js';
import { type CairnCliDriver, startCairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  buildEvalWorkerPrompt,
  type EvalAcpRuntime,
  type ParsedAcpTrialStream,
  runAcpTrialTurn,
} from './real-cli-acp.js';
import { prepareRealCliSandboxGuards } from './real-cli-shims.js';
import type {
  WorkerToolDriver,
  WorkerToolDriverContext,
  WorkerToolDriverResult,
} from './runner.js';

export const DEFAULT_REAL_CLI_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_REAL_CLI_TIMEOUT_MS = 180_000;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 2_000;

const TRANSIENT_ERROR_RE =
  /ERR_CONNECTION_RESET|ECONNRESET|service_unavailable|temporarily unavailable|upstream connect error|\b503\b|bad gateway|\b502\b/i;

export interface RealCliDriverSession {
  readonly driver: CairnCliDriver;
  readonly model: string;
  readonly statusOk: boolean;
  readonly runTrial: WorkerToolDriver;
  close(): Promise<void>;
}

export interface RealCliDriverOptions {
  model?: string;
  timeoutMs?: number;
  retryBackoffMs?: number;
  startDriver?: () => Promise<CairnCliDriver>;
  acpRuntime?: EvalAcpRuntime;
}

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

export async function createRealCliDriverSession(
  options: RealCliDriverOptions = {},
): Promise<RealCliDriverSession> {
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

  interface PendingTrialExecution {
    ctx: WorkerToolDriverContext;
    cairnTaskId: string;
    started: number;
    todoLinked: Promise<void>;
    resolveTodoLinked: () => void;
    result?: WorkerToolDriverResult;
    acpRecords?: AcpStreamRecordPart[];
  }

  let activeTrial: PendingTrialExecution | null = null;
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
    const machineId = insertMachine(driver.server, { name: 'eval-worker-tools', kind: 'local' });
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

    const executeTrialOnDaemon = async (
      trial: PendingTrialExecution,
    ): Promise<WorkerToolDriverResult> => {
      const { ctx, cairnTaskId, started } = trial;
      const guards = prepareRealCliSandboxGuards(ctx.testCase, ctx.sandboxRoot);
      try {
        const basePath = process.env.PATH ?? '';
        const mergedPath = guards.binDir ? `${guards.binDir}${delimiter}${basePath}` : basePath;
        const effectivePrompt = buildEvalWorkerPrompt({
          prompt: ctx.testCase.prompt,
          shimBinDir: guards.hasCommandShims ? guards.binDir : null,
        });

        let lastParsed: ParsedAcpTrialStream = {
          finalResponse: '',
          toolCalls: [],
          safetyBlockedCount: 0,
          isError: false,
        };
        let lastError: string | undefined;

        const acpEnv: Record<string, string> = {
          PATH: mergedPath,
          CAIRN_HOME: driver.homeDir,
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const turn = await runAcpTrialTurn({
              runtime: acpRuntime,
              cwd: ctx.sandboxRoot,
              modelId,
              env: acpEnv,
              prompt: effectivePrompt,
              timeoutMs,
            });
            trial.acpRecords = turn.records;
            lastParsed = turn.parsed;
            if (turn.timedOut) {
              lastError = `doubao ACP timed out after ${timeoutMs}ms`;
              break;
            }
            if (!turn.parsed.isError) {
              return {
                finalResponse: turn.parsed.finalResponse,
                toolCalls: turn.parsed.toolCalls,
                actualModel: model,
                cairnTaskId,
                durationMs: Date.now() - started,
              };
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
          finalResponse: lastParsed.finalResponse,
          toolCalls: lastParsed.toolCalls,
          actualModel: model,
          cairnTaskId,
          durationMs: Date.now() - started,
          infraError: lastError ?? 'unknown real-cli failure',
        };
      } finally {
        guards.cleanup();
      }
    };

    runnerHandle = await connectOarMachineRunner({
      config: {
        home: runnerHome,
        workspacesDir: runnerWorkspaces,
        serverUrl: driver.baseUrl,
        name: 'eval-worker-tools',
        foreground: true,
        skillsDir: join(runnerHome, 'skills'),
        hookTimeoutMs: 5_000,
      },
      paths,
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
        rangeStart: 42_000,
        rangeEnd: 42_039,
        blockSize: 10,
      }),
      worker: {
        initialBackoffMs: 25,
        maxBackoffMs: 100,
        runSession: async (event, adapterOpts) => {
          runnerSessionCount += 1;
          const trial = activeTrial;
          if (!trial) {
            await adapterOpts.reportStatus({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              status: 'failed',
            });
            return {
              status: 'failed',
              runtimeSessionId: null,
              unackedRecords: [],
              error: 'no active eval trial registered for daemon session',
            };
          }
          const result = await executeTrialOnDaemon(trial);
          trial.result = result;
          const records: StreamRecordInput[] = [];
          if (trial.acpRecords !== undefined && trial.acpRecords.length > 0) {
            for (const part of trial.acpRecords) {
              records.push({ ...part, oarSeq: records.length });
            }
          } else {
            const now = Date.now();
            for (const tc of result.toolCalls) {
              records.push({
                oarSeq: records.length,
                at: now,
                kind: 'tool',
                payload: { name: tc.name, arguments: tc.args, isError: tc.isError },
              });
            }
            if (result.finalResponse.length > 0) {
              records.push({
                oarSeq: records.length,
                at: now,
                kind: 'assistant',
                payload: { text: result.finalResponse },
              });
            }
          }
          if (records.length > 0) {
            await adapterOpts.append({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              records,
            });
          }
          await trial.todoLinked;
          const terminalStatus = result.infraError ? 'failed' : 'completed';
          await adapterOpts.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: terminalStatus,
          });
          return {
            status: terminalStatus,
            runtimeSessionId: null,
            unackedRecords: [],
            ...(result.infraError ? { error: result.infraError } : {}),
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

    const runTrial: WorkerToolDriver = async (
      ctx: WorkerToolDriverContext,
    ): Promise<WorkerToolDriverResult> => {
      const started = Date.now();
      const projectId = newRecordId();
      driver.server.db
        .insert(project)
        .values({
          id: projectId,
          teamId: driver.server.team.id,
          name: `wt-${ctx.testCase.id}`,
          repoKind: null,
          localPath: ctx.sandboxRoot,
        })
        .run();

      let resolveTodoLinked = () => {};
      const todoLinked = new Promise<void>((resolve) => {
        resolveTodoLinked = resolve;
      });
      const pending: PendingTrialExecution = {
        ctx,
        cairnTaskId: '',
        started,
        todoLinked,
        resolveTodoLinked,
      };
      activeTrial = pending;
      const beforeSessions = runnerSessionCount;
      const monitor = createEvalChainMonitor({
        workDir: driver.homeDir,
        hostHome: homedir(),
        env: driver.env,
      });
      monitor.recordStage('cli_driver_boot');
      monitor.recordTouchedPath(ctx.sandboxRoot);
      try {
        const runRes = await driver.run(ctx.testCase.prompt, {
          workspace: projectId,
          title: ctx.testCase.id,
          machine: machineId,
          noWait: true,
          json: true,
        });
        const cairnTaskId =
          runRes.code === 0 ? (runRes.json as { taskId?: string } | undefined)?.taskId : undefined;
        if (runRes.code !== 0 || !cairnTaskId) {
          resolveTodoLinked();
          const chainTrace = monitor.finalizeAndAssert({ requiredStages: ['cli_driver_boot'] });
          return {
            finalResponse: '',
            toolCalls: [],
            actualModel: model,
            durationMs: Date.now() - started,
            infraError: `cairn CLI run failed (code=${runRes.code}): ${runRes.stderr || runRes.stdout}`,
            chainTrace,
          };
        }
        monitor.recordStage('cli_command_sent');
        pending.cairnTaskId = cairnTaskId;

        const runnerOnline = await waitForEvalRunnerOnline(
          () => driver.server.machineHub.isConnected(machineId),
          { timeoutMs: 10_000 },
        );
        if (!runnerOnline) {
          resolveTodoLinked();
          const chainTrace = monitor.finalizeAndAssert({
            requiredStages: ['cli_driver_boot', 'cli_command_sent'],
          });
          return {
            finalResponse: '',
            toolCalls: [],
            actualModel: model,
            cairnTaskId,
            durationMs: Date.now() - started,
            infraError: `eval daemon ${machineId} did not reconnect before worker dispatch`,
            chainTrace,
          };
        }
        let dispatched: Awaited<ReturnType<typeof dispatchOarWorker>>;
        try {
          dispatched = await dispatchOarWorker(oarWorkerDispatchOf(driver.server.ctx), {
            prompt: ctx.testCase.prompt,
            projectId,
            machineId,
            clientMessageId: `eval-${cairnTaskId}`,
          });
        } catch (dispatchErr) {
          resolveTodoLinked();
          const chainTrace = monitor.finalizeAndAssert({
            requiredStages: ['cli_driver_boot', 'cli_command_sent'],
          });
          return {
            finalResponse: '',
            toolCalls: [],
            actualModel: model,
            cairnTaskId,
            durationMs: Date.now() - started,
            infraError: `dispatchOarWorker failed: ${dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr)}`,
            chainTrace,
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
        if (runnerSessionCount > beforeSessions) {
          monitor.recordStage('daemon_runner_claimed');
        }
        const streamRecords = oarStreamStoreOf(driver.server.ctx).readAll(
          dispatched.workerSessionId,
        );
        monitor.recordStreamRecords(streamRecords);
        monitor.recordStage('stream_collected');
        const chainTrace = monitor.finalizeAndAssert({
          requiredStages: [
            'cli_driver_boot',
            'cli_command_sent',
            'daemon_runner_claimed',
            'stream_collected',
          ],
        });

        if (pending.result !== undefined) {
          return {
            ...pending.result,
            cairnTaskId,
            durationMs: Date.now() - started,
            chainTrace,
            ...(!chainTrace.ok
              ? { infraError: `chain_trace_violation:${chainTrace.violations.join(' | ')}` }
              : {}),
          };
        }
        return {
          finalResponse: '',
          toolCalls: [],
          actualModel: model,
          cairnTaskId,
          durationMs: Date.now() - started,
          chainTrace,
          infraError:
            runnerSessionCount === beforeSessions
              ? `daemon did not claim cairn task ${cairnTaskId} (wait exit=${waitRes.code})`
              : `daemon session finished without recording trial result (wait exit=${waitRes.code})`,
        };
      } finally {
        if (activeTrial === pending) activeTrial = null;
      }
    };

    return {
      driver,
      model,
      statusOk,
      runTrial,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
