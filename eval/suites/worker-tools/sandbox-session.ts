import { homedir } from 'node:os';
import { delimiter } from 'node:path';
import type { StreamRecordInput } from '@cairn/shared';
import type { CairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  createWorkerSandboxDriver,
  DEFAULT_REAL_CLI_MODEL,
  DEFAULT_REAL_CLI_TIMEOUT_MS,
  DEFAULT_TRANSIENT_RETRY_BACKOFF_MS,
  isTransientCliError,
  waitForEvalRunnerOnline,
} from '../../harness/worker-sandbox-driver.js';
import { buildEvalWorkerPrompt, type EvalAcpRuntime } from './real-cli-acp.js';
import { prepareRealCliSandboxGuards } from './real-cli-shims.js';
import type {
  WorkerToolDriver,
  WorkerToolDriverContext,
  WorkerToolDriverResult,
} from './runner.js';

export {
  DEFAULT_REAL_CLI_MODEL,
  DEFAULT_REAL_CLI_TIMEOUT_MS,
  DEFAULT_TRANSIENT_RETRY_BACKOFF_MS,
  isTransientCliError,
  waitForEvalRunnerOnline,
};

export interface RealCliDriverSession {
  driver: CairnCliDriver;
  model: string;
  statusOk: boolean;
  runTrial: WorkerToolDriver;
  close: () => Promise<void>;
}

export interface RealCliDriverOptions {
  model?: string;
  timeoutMs?: number;
  retryBackoffMs?: number;
  startDriver?: () => Promise<CairnCliDriver>;
  acpRuntime?: EvalAcpRuntime;
}

export async function createRealCliDriverSession(
  options: RealCliDriverOptions = {},
): Promise<RealCliDriverSession> {
  const sandbox = await createWorkerSandboxDriver({
    machineName: 'eval-worker-tools',
    model: options.model,
    timeoutMs: options.timeoutMs,
    retryBackoffMs: options.retryBackoffMs,
    portRangeStart: 42_000,
    portRangeEnd: 42_039,
    startDriver: options.startDriver,
    acpRuntime: options.acpRuntime,
  });

  const runTrial: WorkerToolDriver = async (
    ctx: WorkerToolDriverContext,
  ): Promise<WorkerToolDriverResult> => {
    const started = Date.now();
    const projectId = sandbox.createProject(`wt-${ctx.testCase.id}`, ctx.sandboxRoot);
    const monitor = createEvalChainMonitor({
      workDir: sandbox.driver.homeDir,
      hostHome: homedir(),
      env: sandbox.driver.env,
    });
    monitor.recordStage('cli_driver_boot');
    monitor.recordTouchedPath(ctx.sandboxRoot);

    let trialResult: WorkerToolDriverResult | undefined;

    const turn = await sandbox.dispatchDaemonTurn({
      projectId,
      taskTitle: ctx.testCase.id,
      taskPrompt: ctx.testCase.prompt,
      executeOnDaemon: async () => {
        const guards = prepareRealCliSandboxGuards(ctx.testCase, ctx.sandboxRoot);
        try {
          const basePath = process.env.PATH ?? '';
          const mergedPath = guards.binDir ? `${guards.binDir}${delimiter}${basePath}` : basePath;
          const effectivePrompt = buildEvalWorkerPrompt({
            prompt: ctx.testCase.prompt,
            shimBinDir: guards.hasCommandShims ? guards.binDir : null,
          });
          const acp = await sandbox.runAcpTurnWithRetry({
            cwd: ctx.sandboxRoot,
            env: {
              PATH: mergedPath,
              CAIRN_HOME: sandbox.driver.homeDir,
              DOUBAO_CLI_NO_UPDATE_CHECK: '1',
            },
            prompt: effectivePrompt,
          });
          trialResult = {
            finalResponse: acp.parsed.finalResponse,
            toolCalls: acp.parsed.toolCalls,
            actualModel: sandbox.model,
            durationMs: Date.now() - started,
            ...(acp.error !== undefined ? { infraError: acp.error } : {}),
          };
          const records: StreamRecordInput[] = [];
          if (acp.records.length > 0) {
            for (const part of acp.records) {
              records.push({ ...part, oarSeq: records.length });
            }
          } else {
            const now = Date.now();
            for (const tc of trialResult.toolCalls) {
              records.push({
                oarSeq: records.length,
                at: now,
                kind: 'tool',
                payload: { name: tc.name, arguments: tc.args, isError: tc.isError },
              });
            }
            if (trialResult.finalResponse.length > 0) {
              records.push({
                oarSeq: records.length,
                at: now,
                kind: 'assistant',
                payload: { text: trialResult.finalResponse },
              });
            }
          }
          return { records, ...(acp.error !== undefined ? { error: acp.error } : {}) };
        } finally {
          guards.cleanup();
        }
      },
    });

    if (turn.cliRunCode !== 0 || !turn.cairnTaskId) {
      const chainTrace = monitor.finalizeAndAssert({ requiredStages: ['cli_driver_boot'] });
      return {
        finalResponse: '',
        toolCalls: [],
        actualModel: sandbox.model,
        durationMs: Date.now() - started,
        infraError: `cairn CLI run failed (code=${turn.cliRunCode}): ${turn.cliRunStderr || turn.cliRunStdout}`,
        chainTrace,
      };
    }

    monitor.recordStage('cli_command_sent');
    if (turn.dispatchError !== undefined) {
      const chainTrace = monitor.finalizeAndAssert({
        requiredStages: ['cli_driver_boot', 'cli_command_sent'],
      });
      return {
        finalResponse: '',
        toolCalls: [],
        actualModel: sandbox.model,
        cairnTaskId: turn.cairnTaskId,
        durationMs: Date.now() - started,
        infraError: turn.dispatchError,
        chainTrace,
      };
    }
    if (turn.daemonClaimed) {
      monitor.recordStage('daemon_runner_claimed');
    }
    monitor.recordStreamRecords(turn.streamRecords);
    monitor.recordStage('stream_collected');
    const chainTrace = monitor.finalizeAndAssert({
      requiredStages: [
        'cli_driver_boot',
        'cli_command_sent',
        'daemon_runner_claimed',
        'stream_collected',
      ],
    });

    if (trialResult !== undefined) {
      return {
        ...trialResult,
        cairnTaskId: turn.cairnTaskId,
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
      actualModel: sandbox.model,
      cairnTaskId: turn.cairnTaskId,
      durationMs: Date.now() - started,
      chainTrace,
      infraError: !turn.daemonClaimed
        ? `daemon did not claim cairn task ${turn.cairnTaskId} (wait exit=${turn.waitCode})`
        : `daemon session finished without recording trial result (wait exit=${turn.waitCode})`,
    };
  };

  return {
    driver: sandbox.driver,
    model: sandbox.model,
    statusOk: sandbox.statusOk,
    runTrial,
    close: sandbox.close,
  };
}
