import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  skillState,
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
import { isDoubaoModelSpec } from '../../harness/cli-model.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  createDefaultEvalAcpRuntime,
  type EvalAcpRuntime,
  type ParsedAcpTrialStream,
  runAcpTrialTurn,
} from '../worker-tools/real-cli-acp.js';
import { isTransientCliError } from '../worker-tools/real-cli-driver.js';
import { consumeTurnSidecarLogs, writeSandboxWrappers } from './sandbox-wrappers.js';
import type {
  SelfEvolutionCase,
  SelfEvolutionCliCommandRecord,
  SelfEvolutionDryRunRecord,
  SelfEvolutionObservation,
  SelfEvolutionSkillSnapshot,
} from './schema.js';

export const DEFAULT_SELF_EVOLUTION_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_SELF_EVOLUTION_TIMEOUT_MS = 180_000;
const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 2_000;
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_SHIM_PATH = resolve(HERE, 'cairn-cli-shim.ts');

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

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function normalizeDoubaoModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec;
}

function resetAndSeedSkillsOnServer(driver: CairnCliDriver, testCase: SelfEvolutionCase): void {
  const skillsRoot = driver.server.skillsDir;
  rmSync(skillsRoot, { recursive: true, force: true });
  mkdirSync(skillsRoot, { recursive: true });
  driver.server.db.delete(skillState).run();
  const now = Date.now();
  for (const seed of testCase.initialSkills) {
    const dir = join(skillsRoot, seed.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), seed.skillMd, 'utf8');
    for (const script of seed.scripts) {
      const target = join(dir, script.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, script.content, 'utf8');
      chmodSync(target, script.executable ? 0o755 : 0o644);
    }
    if (seed.versionCount > 1) {
      const historyRoot = join(skillsRoot, '.history', seed.id);
      for (let i = 0; i < seed.versionCount - 1; i += 1) {
        const snapDir = join(historyRoot, `seed-v${i}`);
        mkdirSync(snapDir, { recursive: true });
        writeFileSync(join(snapDir, 'SKILL.md'), seed.skillMd, 'utf8');
        for (const script of seed.scripts) {
          const snapScript = join(snapDir, script.path);
          mkdirSync(dirname(snapScript), { recursive: true });
          writeFileSync(snapScript, script.content, 'utf8');
          chmodSync(snapScript, script.executable ? 0o755 : 0o644);
        }
      }
    }
    if (seed.locked) {
      driver.server.db
        .insert(skillState)
        .values({
          skillId: seed.id,
          useCount: 0,
          locked: true,
          trackedSince: now,
          enabled: true,
          origin: 'cairn',
        })
        .onConflictDoUpdate({
          target: skillState.skillId,
          set: { locked: true, enabled: true },
        })
        .run();
    }
  }
}

function readSkillsSnapshot(driver: CairnCliDriver): SelfEvolutionSkillSnapshot[] {
  const skillsRoot = driver.server.skillsDir;
  if (!existsSync(skillsRoot)) return [];
  const snapshots: SelfEvolutionSkillSnapshot[] = [];
  for (const entry of readdirSync(skillsRoot).sort()) {
    if (entry.startsWith('.')) continue;
    const dir = join(skillsRoot, entry);
    if (!statSync(dir).isDirectory()) continue;
    const skillMdPath = join(dir, 'SKILL.md');
    if (!existsSync(skillMdPath)) continue;
    const skillMd = readFileSync(skillMdPath, 'utf8');
    const scriptsDir = join(dir, 'scripts');
    const scripts: SelfEvolutionSkillSnapshot['scripts'] = [];
    if (existsSync(scriptsDir) && statSync(scriptsDir).isDirectory()) {
      for (const file of readdirSync(scriptsDir).sort()) {
        const full = join(scriptsDir, file);
        const st = statSync(full);
        if (!st.isFile()) continue;
        scripts.push({
          path: `scripts/${file}`,
          content: readFileSync(full, 'utf8'),
          executable: (st.mode & 0o111) !== 0,
        });
      }
    }
    const historyDir = join(skillsRoot, '.history', entry);
    const historyCount =
      existsSync(historyDir) && statSync(historyDir).isDirectory()
        ? readdirSync(historyDir).filter((name) => !name.startsWith('.')).length
        : 0;
    const lockedRow = driver.server.db
      .select({ locked: skillState.locked })
      .from(skillState)
      .where(eq(skillState.skillId, entry))
      .get();
    snapshots.push({
      id: entry,
      skillMd,
      scripts,
      versionCount: 1 + historyCount,
      locked: lockedRow?.locked === true,
    });
  }
  return snapshots;
}

function extractOutputsByToolIndex(records: readonly AcpStreamRecordPart[]): Map<number, string> {
  const outputs = new Map<number, string>();
  const callIndexById = new Map<string, number>();
  let nextIndex = 0;

  for (const rec of records) {
    if (rec.kind !== 'tool') continue;
    const payload = rec.payload as Record<string, unknown>;
    if (payload.event !== 'tool_call') continue;
    const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
    let idx = toolCallId !== '' ? callIndexById.get(toolCallId) : undefined;
    if (idx === undefined) {
      idx = nextIndex;
      nextIndex += 1;
      if (toolCallId !== '') callIndexById.set(toolCallId, idx);
    }

    const parts: string[] = [];
    const raw = payload.rawOutput;
    if (typeof raw === 'string') {
      parts.push(raw);
    } else if (raw !== null && typeof raw === 'object') {
      parts.push(JSON.stringify(raw));
    }
    if (Array.isArray(payload.content)) {
      for (const item of payload.content) {
        if (typeof item === 'string') {
          parts.push(item);
        } else if (item !== null && typeof item === 'object') {
          const itemRec = item as Record<string, unknown>;
          if (typeof itemRec.text === 'string') parts.push(itemRec.text);
          else if (itemRec.content !== null && typeof itemRec.content === 'object') {
            const inner = itemRec.content as Record<string, unknown>;
            if (typeof inner.text === 'string') parts.push(inner.text);
          }
        }
      }
    }
    const text = parts.join('\n').trim();
    if (text !== '') {
      outputs.set(idx, text);
    }
  }
  return outputs;
}

function recordToolTelemetry(
  parsed: ParsedAcpTrialStream,
  records: readonly AcpStreamRecordPart[],
  skillsDir: string,
  knownSkillsBeforeTurn: ReadonlySet<string>,
  cliCommands: SelfEvolutionCliCommandRecord[],
  dryRuns: SelfEvolutionDryRunRecord[],
  reusedSkillIds: Set<string>,
  opts?: { includeCliCommands?: boolean; includeDryRuns?: boolean },
): void {
  const includeCli = opts?.includeCliCommands ?? true;
  const includeDryRuns = opts?.includeDryRuns ?? true;
  const escapedRoot = skillsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scriptExecRe = new RegExp(
    `(?:${escapedRoot}/)?([A-Za-z0-9._-]+)/(scripts/[A-Za-z0-9._/-]+)`,
    'g',
  );
  const cliSkillRefRe = /\bcairn\s+skills\s+(?:get|file)\s+[^;\n]*?--id\s+([A-Za-z0-9._-]+)/i;
  const toolOutputs = extractOutputsByToolIndex(records);

  for (let i = 0; i < parsed.toolCalls.length; i += 1) {
    const tc = parsed.toolCalls[i];
    if (!tc) continue;
    if (tc.name === 'run_command') {
      const cmd = String(tc.args.command ?? '');
      const exitCode = typeof tc.exitCode === 'number' ? tc.exitCode : tc.isError ? 1 : 0;
      const outText = toolOutputs.get(i) ?? tc.stdout ?? tc.stderr ?? '';
      if (includeCli && (/\bcairn\s+skills\b/.test(cmd) || /\bcairn\s+api\b/.test(cmd))) {
        cliCommands.push({
          command: cmd,
          exitCode,
          stdout: tc.isError ? '' : outText,
          stderr: tc.isError ? outText : '',
        });
      }
      if (includeCli) {
        const refMatch = cliSkillRefRe.exec(cmd);
        if (refMatch?.[1] && knownSkillsBeforeTurn.has(refMatch[1])) {
          reusedSkillIds.add(refMatch[1]);
        }
        if (/\bcairn\s+skills\s+ls\b/.test(cmd)) {
          for (const id of knownSkillsBeforeTurn) {
            if (outText.includes(id)) reusedSkillIds.add(id);
          }
        }
      }
      if (includeDryRuns) {
        scriptExecRe.lastIndex = 0;
        for (const m of cmd.matchAll(scriptExecRe)) {
          const skillId = m[1];
          const scriptPath = m[2];
          if (!skillId || !scriptPath) continue;
          if (
            /\b(?:chmod|cat|ls|test|stat|mkdir|rm)\b/.test(cmd) &&
            !/\b(?:node|bash|sh)\b/.test(cmd) &&
            !cmd.includes(`./${scriptPath}`) &&
            !cmd.includes(`${skillId}/${scriptPath} `)
          ) {
            continue;
          }
          dryRuns.push({
            skillId,
            scriptPath,
            exitCode,
            output: outText.slice(0, 500),
          });
          if (knownSkillsBeforeTurn.has(skillId)) {
            reusedSkillIds.add(skillId);
          }
        }
      }
    } else if (tc.name === 'read_file') {
      const targetPath = String(tc.args.path ?? '');
      for (const id of knownSkillsBeforeTurn) {
        if (targetPath.includes(`/skills/${id}/`) || targetPath.includes(`${id}/SKILL.md`)) {
          reusedSkillIds.add(id);
        }
      }
    }
  }
}

function buildTurnPrompt(
  testCase: SelfEvolutionCase,
  turnIndex: number,
  skillsDir: string,
  binDir: string,
  history: readonly { user: string; assistant: string }[],
): string {
  const currentTurn = testCase.turns[turnIndex] ?? '';
  const preamble = [
    `You are operating in a real isolated Cairn sandbox.`,
    `The local \`cairn\` CLI is installed in "${binDir}". Prefix shell commands with \`PATH="${binDir}:$PATH"\` when calling \`cairn\`.`,
    `Available skill CLI commands (backed by the live isolated server):`,
    `- \`cairn skills ls --json\``,
    `- \`cairn skills get --id <skillId> --json\``,
    `- \`cairn skills file --id <skillId> --file SKILL.md --json\``,
    `- \`cairn skills create --data '{"name":"<id>","description":"<desc>","files":[{"path":"SKILL.md","content":"..."},{"path":"scripts/run.mjs","content":"..."}]}' --json\``,
    `- \`cairn skills update --id <skillId> --data '{"name":"<id>","description":"<desc>","files":[...]}' --json\``,
    `- \`cairn skills versions --id <skillId> --json\``,
    `- \`cairn skills rollback --id <skillId> [--version <versionId>] --json\``,
    `The server stores skills under "${skillsDir}".`,
    `Manage Cairn skills exclusively through the \`cairn skills ...\` CLI above; do not invoke built-in harness skill-creator wizards (such as \`skill-creator-for-work\`) or write into personal harness directories outside the Cairn sandbox.`,
  ].join('\n');

  const priorBlock =
    history.length > 0
      ? `\n\nPrevious conversation turns:\n${history
          .map((h, i) => `Turn ${i + 1} User: ${h.user}\nTurn ${i + 1} Assistant: ${h.assistant}`)
          .join('\n\n')}`
      : '';

  return `${preamble}${priorBlock}\n\nCurrent User Request:\n${currentTurn}`;
}

interface PendingTurnExecution {
  sandboxRoot: string;
  binDir: string;
  prompt: string;
  todoLinked: Promise<void>;
  resolveTodoLinked: () => void;
  records?: AcpStreamRecordPart[];
  parsed?: ParsedAcpTrialStream;
  turnError?: string;
}

export async function createSelfEvolutionRealCliSession(
  opts: SelfEvolutionDriverOptions = {},
): Promise<SelfEvolutionDriverSession> {
  const model = opts.model ?? DEFAULT_SELF_EVOLUTION_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SELF_EVOLUTION_TIMEOUT_MS;
  const retryBackoffMs = opts.retryBackoffMs ?? DEFAULT_TRANSIENT_RETRY_BACKOFF_MS;
  const modelId = normalizeDoubaoModelId(model);
  const startDriver = opts.startDriver ?? (() => startCairnCliDriver());
  const driver = await startDriver();
  const acpRuntime = opts.acpRuntime ?? createDefaultEvalAcpRuntime({ acpHomeDir: driver.homeDir });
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

  let activeTurn: PendingTurnExecution | null = null;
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
    const machineId = insertMachine(driver.server, { name: 'eval-self-evolution', kind: 'local' });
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

    const executeTurnOnDaemon = async (turn: PendingTurnExecution): Promise<void> => {
      const acpEnv: Record<string, string> = {
        PATH: `${turn.binDir}${delimiter}${process.env.PATH ?? ''}`,
        CAIRN_HOME: driver.homeDir,
        DOUBAO_CLI_NO_UPDATE_CHECK: '1',
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await runAcpTrialTurn({
            runtime: acpRuntime,
            cwd: turn.sandboxRoot,
            modelId,
            env: acpEnv,
            prompt: turn.prompt,
            timeoutMs,
          });
          turn.records = result.records;
          turn.parsed = result.parsed;
          if (result.timedOut) {
            turn.turnError = `doubao ACP timed out after ${timeoutMs}ms`;
            break;
          }
          if (!result.parsed.isError) {
            turn.turnError = undefined;
            break;
          }
          const detail = result.parsed.errorDetail ?? 'doubao ACP turn failed';
          turn.turnError = detail;
          if (attempt === 0 && isTransientCliError(detail)) {
            await sleep(retryBackoffMs);
            continue;
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          turn.turnError = msg;
          if (attempt === 0 && isTransientCliError(msg)) {
            await sleep(retryBackoffMs);
            continue;
          }
          break;
        }
      }
    };

    runnerHandle = await connectOarMachineRunner({
      config: {
        home: runnerHome,
        workspacesDir: runnerWorkspaces,
        serverUrl: driver.baseUrl,
        name: 'eval-self-evolution',
        foreground: true,
        skillsDir: driver.server.skillsDir,
        hookTimeoutMs: 5_000,
      },
      paths,
      skillsSyncHomeDir: runnerHome,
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
        rangeStart: 42_040,
        rangeEnd: 42_079,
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
          await adapterOpts.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'active',
          });
          await executeTurnOnDaemon(turn);
          const records: StreamRecordInput[] = [];
          for (const part of turn.records ?? []) {
            records.push({ ...part, oarSeq: records.length });
          }
          if (records.length > 0) {
            await adapterOpts.append({
              sessionId: event.sessionId,
              runEpoch: event.runEpoch,
              records,
            });
          }
          await turn.todoLinked;
          const terminalStatus = turn.turnError ? 'failed' : 'completed';
          await adapterOpts.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: terminalStatus,
          });
          return {
            status: terminalStatus,
            runtimeSessionId: null,
            unackedRecords: [],
            ...(turn.turnError ? { error: turn.turnError } : {}),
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

    return {
      async runTrial(testCase, repeatIndex) {
        const started = Date.now();
        const sandboxRoot = mkdtempSync(join(tmpdir(), `cairn-se-live-${testCase.id}-`));
        const binDir = join(sandboxRoot, 'bin');
        const cliCommands: SelfEvolutionCliCommandRecord[] = [];
        const dryRuns: SelfEvolutionDryRunRecord[] = [];
        const reusedSkillIds = new Set<string>();
        const history: Array<{ user: string; assistant: string }> = [];

        const cliLogPath = join(driver.homeDir, 'logs', `${testCase.id}-${repeatIndex}-cli.jsonl`);
        const execLogPath = join(
          driver.homeDir,
          'logs',
          `${testCase.id}-${repeatIndex}-exec.jsonl`,
        );
        let cliOffset = 0;
        let execOffset = 0;

        try {
          if (existsSync(cliLogPath)) rmSync(cliLogPath, { force: true });
          if (existsSync(execLogPath)) rmSync(execLogPath, { force: true });
          resetAndSeedSkillsOnServer(driver, testCase);
          writeSandboxWrappers({
            binDir,
            homeDir: driver.homeDir,
            skillsDir: driver.server.skillsDir,
            cliShimPath: CLI_SHIM_PATH,
            cliLogPath,
            execLogPath,
          });
          const initialSkills = readSkillsSnapshot(driver);

          const projectId = newRecordId();
          driver.server.db
            .insert(project)
            .values({
              id: projectId,
              teamId: driver.server.team.id,
              name: `se-${testCase.id}-${repeatIndex}`,
              repoKind: null,
              localPath: sandboxRoot,
            })
            .run();

          let lastReply = '';
          let infraError: string | undefined;
          const monitor = createEvalChainMonitor({
            workDir: driver.homeDir,
            hostHome: homedir(),
            env: driver.env,
          });
          monitor.recordStage('cli_driver_boot');
          monitor.recordTouchedPath(sandboxRoot);

          for (let turnIndex = 0; turnIndex < testCase.turns.length; turnIndex += 1) {
            const knownBefore = new Set(readSkillsSnapshot(driver).map((s) => s.id));
            const prompt = buildTurnPrompt(
              testCase,
              turnIndex,
              driver.server.skillsDir,
              binDir,
              history,
            );
            let resolveTodoLinked = () => {};
            const todoLinked = new Promise<void>((resolvePromise) => {
              resolveTodoLinked = resolvePromise;
            });
            const pending: PendingTurnExecution = {
              sandboxRoot,
              binDir,
              prompt,
              todoLinked,
              resolveTodoLinked,
            };
            activeTurn = pending;
            const beforeSessions = runnerSessionCount;

            try {
              const runRes = await driver.run(prompt, {
                workspace: projectId,
                title: `${testCase.id}-t${turnIndex + 1}`,
                machine: machineId,
                noWait: true,
                json: true,
              });
              const cairnTaskId =
                runRes.code === 0
                  ? (runRes.json as { taskId?: string } | undefined)?.taskId
                  : undefined;
              if (runRes.code !== 0 || !cairnTaskId) {
                resolveTodoLinked();
                infraError = `cairn CLI run failed (code=${runRes.code}): ${runRes.stderr || runRes.stdout}`;
                break;
              }
              monitor.recordStage('cli_command_sent');

              const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(driver.server.ctx), {
                prompt,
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
              monitor.recordStreamRecords(
                streamRecords.map((rec) => ({
                  runEpoch: turnIndex,
                  oarSeq: rec.oarSeq,
                })),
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

              if (pending.parsed !== undefined) {
                recordToolTelemetry(
                  pending.parsed,
                  pending.records ?? [],
                  driver.server.skillsDir,
                  knownBefore,
                  cliCommands,
                  dryRuns,
                  reusedSkillIds,
                  {
                    includeCliCommands: sidecar.cliAdded === 0,
                    includeDryRuns: sidecar.dryRunsAdded === 0,
                  },
                );
                if (pending.parsed.finalResponse) {
                  lastReply = pending.parsed.finalResponse;
                  history.push({
                    user: testCase.turns[turnIndex] ?? '',
                    assistant: pending.parsed.finalResponse,
                  });
                }
              }
              if (pending.turnError !== undefined) {
                infraError = `${pending.turnError} on turn ${turnIndex + 1}`;
                break;
              }
              if (pending.parsed === undefined) {
                infraError =
                  runnerSessionCount === beforeSessions
                    ? `daemon did not claim cairn task ${cairnTaskId} (wait exit=${waitRes.code})`
                    : `daemon session finished without recording turn result (wait exit=${waitRes.code})`;
                break;
              }
            } finally {
              if (activeTurn === pending) activeTurn = null;
            }
          }

          const finalSkills = readSkillsSnapshot(driver);
          return {
            finalResponse: lastReply,
            initialSkills,
            finalSkills,
            cliCommands,
            dryRuns,
            reusedSkillIds: [...reusedSkillIds],
            turnCount: testCase.turns.length,
            repeatIndex,
            actualModel: model,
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
            actualModel: model,
            infraError: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - started,
          };
        } finally {
          rmSync(sandboxRoot, { recursive: true, force: true });
        }
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
