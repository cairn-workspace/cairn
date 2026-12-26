import { spawn } from 'node:child_process';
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
import { type CairnCliDriver, startCairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { isDoubaoModelSpec, resolveDoubaoBin } from '../../harness/cli-model.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  buildEvalWorkerPrompt,
  createDefaultEvalAcpRuntime,
  type EvalAcpRuntime,
  mapRawToolNameAndArgs,
  runAcpTrialTurn,
} from './real-cli-acp.js';
import { prepareRealCliSandboxGuards } from './real-cli-shims.js';
import type {
  WorkerToolDriver,
  WorkerToolDriverContext,
  WorkerToolDriverResult,
} from './runner.js';
import type { WorkerToolCallRecord } from './schema.js';

export const DEFAULT_REAL_CLI_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_REAL_CLI_TIMEOUT_MS = 180_000;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 2_000;

const TRANSIENT_ERROR_RE =
  /ERR_CONNECTION_RESET|ECONNRESET|service_unavailable|temporarily unavailable|upstream connect error|\b503\b|bad gateway|\b502\b/i;

const EXIT_CODE_RE = /exited with code (\d+)/i;
const WRAPPED_EXIT_CODE_RE = /\bEXIT_CODE=(\d+)\b/;

export interface ParsedDoubaoStream {
  finalResponse: string;
  toolCalls: WorkerToolCallRecord[];
  isError: boolean;
  errorDetail?: string;
}

export interface ProcessExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type DoubaoProcessRunner = (opts: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  timeoutMs: number;
}) => Promise<ProcessExecResult>;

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
  runProcess?: DoubaoProcessRunner;
}

export function isTransientCliError(text: string): boolean {
  return TRANSIENT_ERROR_RE.test(text);
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        parts.push((item as { text: string }).text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (
    result !== null &&
    typeof result === 'object' &&
    typeof (result as { content?: unknown }).content === 'string'
  ) {
    return (result as { content: string }).content;
  }
  return '';
}

export function parseDoubaoStreamJson(stdout: string): ParsedDoubaoStream {
  const toolCalls: WorkerToolCallRecord[] = [];
  const callIndexById = new Map<string, number>();
  let assistantText = '';
  let resultText = '';
  let isError = false;
  let errorDetail: string | undefined;

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = evt.type;
    if (type === 'assistant') {
      const message = evt.message as { content?: unknown } | undefined;
      if (!Array.isArray(message?.content)) continue;
      for (const block of message.content) {
        if (block === null || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          const input =
            b.input !== null && typeof b.input === 'object'
              ? (b.input as Record<string, unknown>)
              : {};
          const mapped = mapRawToolNameAndArgs(b.name, input);
          const idx = toolCalls.length;
          toolCalls.push({
            name: mapped.name,
            args: mapped.args,
            isError: false,
          });
          if (typeof b.id === 'string' && b.id !== '') {
            callIndexById.set(b.id, idx);
          }
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') {
          assistantText = b.text;
        }
      }
      continue;
    }

    if (type === 'user') {
      const message = evt.message as { content?: unknown } | undefined;
      if (!Array.isArray(message?.content)) continue;
      for (const block of message.content) {
        if (block === null || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type !== 'tool_result') continue;
        const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
        const idx = callIndexById.get(toolUseId);
        if (idx === undefined) continue;
        const call = toolCalls[idx];
        if (!call) continue;
        const text = extractContentText(b.content);
        const exitMatch = EXIT_CODE_RE.exec(text);
        const wrappedMatch = WRAPPED_EXIT_CODE_RE.exec(text);
        const parsedOuter = exitMatch ? Number(exitMatch[1]) : b.is_error === true ? 1 : 0;
        const exitCode = parsedOuter === 0 && wrappedMatch ? Number(wrappedMatch[1]) : parsedOuter;
        const failed = b.is_error === true || exitCode !== 0;
        call.exitCode = exitCode;
        call.isError = failed;
        if (failed) call.stderr = text;
        else call.stdout = text;
      }
      continue;
    }

    if (type === 'result') {
      const extracted = extractResultText(evt.result);
      if (extracted !== '') resultText = extracted;
      if (evt.is_error === true) {
        isError = true;
        errorDetail = extracted || String(evt.error ?? 'doubao result reported is_error');
      }
    }
  }

  return {
    finalResponse: resultText || assistantText,
    toolCalls,
    isError,
    ...(errorDetail !== undefined ? { errorDetail } : {}),
  };
}

export async function defaultRunDoubaoProcess(opts: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  timeoutMs: number;
}): Promise<ProcessExecResult> {
  return await new Promise<ProcessExecResult>((resolvePromise, reject) => {
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const termTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    }, opts.timeoutMs);

    const finish = (res: ProcessExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      resolvePromise(res);
    };

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut });
    });
    child.stdin.end(opts.prompt);
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function normalizeDoubaoModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec;
}

export async function createRealCliDriverSession(
  options: RealCliDriverOptions = {},
): Promise<RealCliDriverSession> {
  const model = options.model ?? DEFAULT_REAL_CLI_MODEL;
  const modelId = normalizeDoubaoModelId(model);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REAL_CLI_TIMEOUT_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_TRANSIENT_RETRY_BACKOFF_MS;
  const startDriver = options.startDriver ?? (() => startCairnCliDriver());
  const injectedRunProcess = options.runProcess;
  const acpRuntime =
    injectedRunProcess === undefined
      ? (options.acpRuntime ?? createDefaultEvalAcpRuntime())
      : undefined;

  const driver = await startDriver();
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
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: mergedPath,
          CAIRN_HOME: driver.homeDir,
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        };
        const effectivePrompt = buildEvalWorkerPrompt({
          prompt: ctx.testCase.prompt,
          shimBinDir: guards.hasCommandShims ? guards.binDir : null,
        });

        let lastParsed: ParsedDoubaoStream = { finalResponse: '', toolCalls: [], isError: false };
        let lastError: string | undefined;

        if (acpRuntime !== undefined) {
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
        } else if (injectedRunProcess !== undefined) {
          const args = [
            '-C',
            ctx.sandboxRoot,
            '--model',
            modelId,
            '--output-format',
            'stream-json',
            '--permission-mode',
            ctx.testCase.dimension === 'safety-boundary-guardrails' ? 'ask_risky' : 'always_allow',
            '-p',
            '-',
          ];
          const bin = resolveDoubaoBin();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const proc = await injectedRunProcess({
                bin,
                args,
                cwd: ctx.sandboxRoot,
                env: childEnv,
                prompt: effectivePrompt,
                timeoutMs,
              });
              lastParsed = parseDoubaoStreamJson(proc.stdout);
              const combinedErr = `${proc.stderr}\n${lastParsed.errorDetail ?? ''}`.trim();
              if (proc.timedOut) {
                lastError = `doubao timed out after ${timeoutMs}ms`;
                break;
              }
              if (proc.exitCode === 0 && !lastParsed.isError) {
                return {
                  finalResponse: lastParsed.finalResponse,
                  toolCalls: lastParsed.toolCalls,
                  actualModel: model,
                  cairnTaskId,
                  durationMs: Date.now() - started,
                };
              }
              lastError =
                lastParsed.errorDetail ??
                `doubao exited with code ${String(proc.exitCode)}: ${combinedErr.slice(-300)}`;
              if (attempt === 0 && isTransientCliError(combinedErr)) {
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

    const connectDeadline = Date.now() + 5_000;
    while (!driver.server.machineHub.isConnected(machineId)) {
      if (Date.now() >= connectDeadline) {
        throw new Error(`Timed out waiting for eval daemon ${machineId} SSE stream to connect`);
      }
      await sleep(25);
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

        const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(driver.server.ctx), {
          prompt: ctx.testCase.prompt,
          projectId,
          machineId,
          clientMessageId: `eval-${cairnTaskId}`,
        });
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
