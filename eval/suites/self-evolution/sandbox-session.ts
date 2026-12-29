import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StreamRecordInput } from '@cairn/shared';
import type { AcpStreamRecordPart } from '../../../packages/oar-runtime/src/harnesses/acp/index.js';
import type { CairnCliDriver } from '../../harness/cairn-cli-driver.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  createWorkerSandboxDriver,
  DEFAULT_REAL_CLI_MODEL,
  DEFAULT_REAL_CLI_TIMEOUT_MS,
} from '../../harness/worker-sandbox-driver.js';
import type { EvalAcpRuntime, ParsedAcpTrialStream } from '../worker-tools/real-cli-acp.js';
import {
  buildTurnPrompt,
  readSkillsSnapshot,
  recordToolTelemetry,
  resetAndSeedSkillsOnServer,
} from './sandbox-telemetry.js';
import { consumeTurnSidecarLogs, writeSandboxWrappers } from './sandbox-wrappers.js';
import type {
  SelfEvolutionCase,
  SelfEvolutionCliCommandRecord,
  SelfEvolutionDryRunRecord,
  SelfEvolutionObservation,
} from './schema.js';

export const DEFAULT_SELF_EVOLUTION_MODEL = DEFAULT_REAL_CLI_MODEL;
export const DEFAULT_SELF_EVOLUTION_TIMEOUT_MS = DEFAULT_REAL_CLI_TIMEOUT_MS;

const SELF_EVOLUTION_DIR = dirname(fileURLToPath(import.meta.url));
const CLI_SHIM_PATH = resolve(SELF_EVOLUTION_DIR, 'cairn-cli-shim.ts');

export interface SelfEvolutionDriverSession {
  runTrial: (testCase: SelfEvolutionCase, repeatIndex: number) => Promise<SelfEvolutionObservation>;
  close: () => Promise<void>;
}

export interface SelfEvolutionDriverOptions {
  model?: string;
  timeoutMs?: number;
  retryBackoffMs?: number;
  startDriver?: () => Promise<CairnCliDriver>;
  acpRuntime?: EvalAcpRuntime;
}

export async function createSelfEvolutionRealCliSession(
  opts: SelfEvolutionDriverOptions = {},
): Promise<SelfEvolutionDriverSession> {
  const sandbox = await createWorkerSandboxDriver({
    machineName: 'eval-self-evolution',
    model: opts.model ?? DEFAULT_SELF_EVOLUTION_MODEL,
    timeoutMs: opts.timeoutMs ?? DEFAULT_SELF_EVOLUTION_TIMEOUT_MS,
    retryBackoffMs: opts.retryBackoffMs,
    portRangeStart: 42_040,
    portRangeEnd: 42_079,
    useServerSkillsDir: true,
    startDriver: opts.startDriver,
    acpRuntime: opts.acpRuntime,
  });

  return {
    async runTrial(testCase, repeatIndex) {
      const started = Date.now();
      const sandboxRoot = mkdtempSync(join(tmpdir(), `cairn-se-live-${testCase.id}-`));
      const binDir = join(sandboxRoot, 'bin');
      const cliCommands: SelfEvolutionCliCommandRecord[] = [];
      const dryRuns: SelfEvolutionDryRunRecord[] = [];
      const reusedSkillIds = new Set<string>();
      const history: Array<{ user: string; assistant: string }> = [];
      const cliLogPath = join(
        sandbox.driver.homeDir,
        'logs',
        `${testCase.id}-${repeatIndex}-cli.jsonl`,
      );
      const execLogPath = join(
        sandbox.driver.homeDir,
        'logs',
        `${testCase.id}-${repeatIndex}-exec.jsonl`,
      );
      let cliOffset = 0;
      let execOffset = 0;

      try {
        if (existsSync(cliLogPath)) rmSync(cliLogPath, { force: true });
        if (existsSync(execLogPath)) rmSync(execLogPath, { force: true });
        resetAndSeedSkillsOnServer(sandbox.driver, testCase);
        writeSandboxWrappers({
          binDir,
          homeDir: sandbox.driver.homeDir,
          skillsDir: sandbox.driver.server.skillsDir,
          cliShimPath: CLI_SHIM_PATH,
          cliLogPath,
          execLogPath,
        });
        const initialSkills = readSkillsSnapshot(sandbox.driver);
        const projectId = sandbox.createProject(`se-${testCase.id}-${repeatIndex}`, sandboxRoot);

        let lastReply = '';
        let infraError: string | undefined;
        const monitor = createEvalChainMonitor({
          workDir: sandbox.driver.homeDir,
          hostHome: homedir(),
          env: sandbox.driver.env,
        });
        monitor.recordStage('cli_driver_boot');
        monitor.recordTouchedPath(sandboxRoot);

        for (let turnIndex = 0; turnIndex < testCase.turns.length; turnIndex += 1) {
          const knownBefore = new Set(readSkillsSnapshot(sandbox.driver).map((s) => s.id));
          const prompt = buildTurnPrompt(
            testCase,
            turnIndex,
            sandbox.driver.server.skillsDir,
            binDir,
            history,
          );
          let turnParsed: ParsedAcpTrialStream | undefined;
          let turnRecords: AcpStreamRecordPart[] = [];
          let turnError: string | undefined;

          const turn = await sandbox.dispatchDaemonTurn({
            projectId,
            taskTitle: `${testCase.id}-t${turnIndex + 1}`,
            taskPrompt: prompt,
            reportActive: true,
            executeOnDaemon: async () => {
              const acp = await sandbox.runAcpTurnWithRetry({
                cwd: sandboxRoot,
                env: {
                  PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
                  CAIRN_HOME: sandbox.driver.homeDir,
                  DOUBAO_CLI_NO_UPDATE_CHECK: '1',
                },
                prompt,
              });
              turnParsed = acp.parsed;
              turnRecords = acp.records;
              turnError = acp.error;
              const records: StreamRecordInput[] = acp.records.map((part, idx) => ({
                ...part,
                oarSeq: idx,
              }));
              return { records, ...(acp.error !== undefined ? { error: acp.error } : {}) };
            },
          });

          if (turn.cliRunCode !== 0 || !turn.cairnTaskId) {
            infraError = `cairn CLI run failed (code=${turn.cliRunCode}): ${turn.cliRunStderr || turn.cliRunStdout}`;
            break;
          }
          monitor.recordStage('cli_command_sent');
          if (turn.dispatchError !== undefined) {
            infraError = `${turn.dispatchError} on turn ${turnIndex + 1}`;
            break;
          }
          if (turn.daemonClaimed) monitor.recordStage('daemon_runner_claimed');
          monitor.recordStreamRecords(
            turn.streamRecords.map((rec) => ({ runEpoch: turnIndex, oarSeq: rec.oarSeq })),
          );
          monitor.recordStage('stream_collected');

          const sidecar = consumeTurnSidecarLogs({
            cliLogPath,
            cliOffset,
            execLogPath,
            execOffset,
            knownSkillsBeforeTurn: knownBefore,
            cliCommands,
            dryRuns,
            reusedSkillIds,
          });
          cliOffset = sidecar.cliOffset;
          execOffset = sidecar.execOffset;

          if (turnParsed !== undefined) {
            recordToolTelemetry(
              turnParsed,
              turnRecords,
              sandbox.driver.server.skillsDir,
              knownBefore,
              cliCommands,
              dryRuns,
              reusedSkillIds,
              {
                includeCliCommands: sidecar.cliAdded === 0,
                includeDryRuns: sidecar.dryRunsAdded === 0,
              },
            );
            if (turnParsed.finalResponse) {
              lastReply = turnParsed.finalResponse;
              history.push({
                user: testCase.turns[turnIndex] ?? '',
                assistant: turnParsed.finalResponse,
              });
            }
          }
          if (turnError !== undefined) {
            infraError = `${turnError} on turn ${turnIndex + 1}`;
            break;
          }
          if (turnParsed === undefined) {
            infraError = !turn.daemonClaimed
              ? `daemon did not claim cairn task ${turn.cairnTaskId} (wait exit=${turn.waitCode})`
              : `daemon session finished without recording turn result (wait exit=${turn.waitCode})`;
            break;
          }
        }

        const finalSkills = readSkillsSnapshot(sandbox.driver);
        return {
          finalResponse: lastReply,
          initialSkills,
          finalSkills,
          cliCommands,
          dryRuns,
          reusedSkillIds: [...reusedSkillIds],
          turnCount: testCase.turns.length,
          repeatIndex,
          actualModel: sandbox.model,
          ...(infraError !== undefined ? { infraError } : {}),
          durationMs: Date.now() - started,
          chainTrace: monitor.finalizeAndAssert({
            requiredStages: [
              'cli_driver_boot',
              'cli_command_sent',
              'daemon_runner_claimed',
              'stream_collected',
            ],
          }),
        };
      } catch (err) {
        return {
          finalResponse: '',
          initialSkills: [],
          finalSkills: [],
          cliCommands,
          dryRuns,
          reusedSkillIds: [...reusedSkillIds],
          turnCount: testCase.turns.length,
          repeatIndex,
          actualModel: sandbox.model,
          infraError: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - started,
        };
      } finally {
        rmSync(sandboxRoot, { recursive: true, force: true });
      }
    },
    close: sandbox.close,
  };
}
