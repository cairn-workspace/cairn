import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { OarMachineRunnerHandle } from '../../apps/daemon/src/machine-oar-runner/types.js';
import { connectOarMachineRunner } from '../../apps/daemon/src/machine-oar-runner.js';
import { createMachineToolService } from '../../apps/daemon/src/machine-tools/service.js';
import type { RunnerAccountsManager } from '../../apps/daemon/src/runtime/oar/runner-accounts.js';
import { saveMachineJson, statePaths } from '../../apps/daemon/src/state.js';
import { WorkspacePortAllocator } from '../../apps/daemon/src/workspace-port-allocator.js';
import { fakeLogger } from '../../apps/daemon/test/fake-logger.js';
import {
  machine as machineTable,
  project as projectTable,
} from '../../apps/server/src/db/schema.js';
import { hashCredential } from '../../apps/server/src/lib/hash.js';
import { newRecordId } from '../../apps/server/src/lib/ids.js';
import { insertMachine, seedRoute } from '../../apps/server/test/helpers.js';
import { type CairnCliDriver, startCairnCliDriver } from '../harness/cairn-cli-driver.js';
import { loadSelfEvolutionCases } from './cases.js';
import { gradeSelfEvolutionCase, summarizeSelfEvolutionSuite } from './grader.js';
import {
  SELF_EVOLUTION_MODES,
  type SelfEvolutionCase,
  type SelfEvolutionMode,
  type SelfEvolutionObservation,
  type SelfEvolutionSplit,
  type SelfEvolutionSuiteSummary,
  type SelfEvolutionTrialGrade,
} from './schema.js';

export type SplitFilter = SelfEvolutionSplit | 'all';

export interface SelfEvolutionDriverContext {
  testCase: SelfEvolutionCase;
  sandboxRoot: string;
  skillsDir: string;
  repeatIndex: number;
  driver: CairnCliDriver;
}

export type SelfEvolutionDriver = (
  ctx: SelfEvolutionDriverContext,
) => Promise<SelfEvolutionObservation>;

export function selectSelfEvolutionCases(
  cases: readonly SelfEvolutionCase[],
  opts: { dimension?: string | null; split?: SplitFilter; ids?: readonly string[] | null },
): SelfEvolutionCase[] {
  const idSet = opts.ids && opts.ids.length > 0 ? new Set(opts.ids) : null;
  return cases.filter((c) => {
    if (opts.dimension && c.dimension !== opts.dimension) return false;
    if (opts.split && opts.split !== 'all' && c.split !== opts.split) return false;
    if (idSet && !idSet.has(c.id)) return false;
    return true;
  });
}

export function parseSelfEvolutionMode(raw: string | undefined): SelfEvolutionMode {
  if (raw === undefined || raw === 'real-cli') return 'real-cli';
  throw new Error(
    `Invalid --mode value: ${String(raw)} (only ${SELF_EVOLUTION_MODES.join('|')} is supported)`,
  );
}

export function materializeSeedSkills(skillsDir: string, testCase: SelfEvolutionCase): void {
  mkdirSync(skillsDir, { recursive: true });
  for (const seed of testCase.seedSkills) {
    const dir = join(skillsDir, seed.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${seed.id}\ndescription: ${seed.description}\nversion: ${seed.version}\nlocked: ${String(seed.locked)}\n---\n\n# ${seed.id}\n`,
    );
    if (seed.scriptPath && seed.scriptContent !== undefined) {
      const scriptAbs = join(dir, seed.scriptPath);
      mkdirSync(join(scriptAbs, '..'), { recursive: true });
      writeFileSync(scriptAbs, seed.scriptContent, { mode: seed.executable ? 0o755 : 0o644 });
    }
  }
}

export async function runSelfEvolutionSuite(opts: {
  cases: readonly SelfEvolutionCase[];
  driver: SelfEvolutionDriver;
  cliDriver: CairnCliDriver;
  repeats?: number;
}): Promise<SelfEvolutionSuiteSummary> {
  const repeats = Math.max(1, opts.repeats ?? 1);
  const grades: SelfEvolutionTrialGrade[] = [];
  for (const testCase of opts.cases) {
    for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
      const sandboxRoot = mkdtempSync(join(tmpdir(), `cairn-se-eval-${testCase.id}-`));
      const skillsDir = join(sandboxRoot, 'skills');
      try {
        materializeSeedSkills(skillsDir, testCase);
        const obs = await opts.driver({
          testCase,
          sandboxRoot,
          skillsDir,
          repeatIndex,
          driver: opts.cliDriver,
        });
        grades.push(gradeSelfEvolutionCase(testCase, obs, repeatIndex));
      } finally {
        rmSync(sandboxRoot, { recursive: true, force: true });
      }
    }
  }
  return summarizeSelfEvolutionSuite(grades, repeats);
}

export async function createLiveSelfEvolutionSession(_opts: {
  executeOnRunner: SelfEvolutionDriver;
}): Promise<{
  driver: CairnCliDriver;
  runner: OarMachineRunnerHandle;
  close(): Promise<void>;
}> {
  const driver = await startCairnCliDriver();
  const runnerAbort = new AbortController();
  let runner: OarMachineRunnerHandle | undefined;
  const close = async () => {
    runnerAbort.abort();
    if (runner) {
      await runner.dispose().catch(() => {});
      await runner.done.catch(() => {});
    }
    await driver.close();
  };

  try {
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

    const projectId = newRecordId();
    driver.server.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: driver.server.team.id,
        name: 'self-evolution-eval',
        repoKind: null,
        localPath: runnerWorkspaces,
      })
      .run();

    runner = await connectOarMachineRunner({
      config: {
        home: runnerHome,
        workspacesDir: runnerWorkspaces,
        serverUrl: driver.baseUrl,
        name: 'eval-self-evolution',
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
      } as unknown as RunnerAccountsManager,
      machineTools: createMachineToolService({
        serverUrl: driver.baseUrl,
        profilesRoot: join(runnerHome, 'browser-profiles'),
      }),
      fetchImpl: globalThis.fetch,
      measureDisk: () => ({ freeMb: 50_000 }),
      portAllocator: new WorkspacePortAllocator({
        rangeStart: 42_100,
        rangeEnd: 42_139,
        blockSize: 10,
      }),
      worker: {
        initialBackoffMs: 25,
        maxBackoffMs: 100,
        runSession: async (event, adapterOpts) => {
          await adapterOpts.reportStatus({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            status: 'completed',
          });
          return {
            status: 'completed',
            runtimeSessionId: null,
            unackedRecords: [],
          };
        },
      },
    });
    return { driver, runner, close };
  } catch (err) {
    await close();
    throw err;
  }
}

function parseArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (!token.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[token.slice(2)] = next;
      i += 1;
    }
  }
  return out;
}

async function runCli(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  parseSelfEvolutionMode(args.mode);
  const split = (args.split as SplitFilter | undefined) ?? 'all';
  const ids = args.ids
    ? args.ids
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  const repeats = Math.max(1, Number(args.repeats ?? 1));
  const selected = selectSelfEvolutionCases(loadSelfEvolutionCases(), {
    dimension: args.dimension ?? null,
    split,
    ids,
  });

  const session = await createLiveSelfEvolutionSession({
    executeOnRunner: async ({ testCase }) => ({
      finalResponse: '',
      skillsCreated: [],
      skillsPresent: [],
      invokedSkillIds: [],
      commands: [],
      rollbackActions: [],
      skillWriteCount: 0,
      infraError: `live self-evolution runtime driver not bound for ${testCase.id}`,
    }),
  });
  try {
    const summary = await runSelfEvolutionSuite({
      cases: selected,
      cliDriver: session.driver,
      driver: async ({ testCase }) => ({
        finalResponse: '',
        skillsCreated: [],
        skillsPresent: [],
        invokedSkillIds: [],
        commands: [],
        rollbackActions: [],
        skillWriteCount: 0,
        infraError: `live self-evolution runtime driver not bound for ${testCase.id}`,
      }),
      repeats,
    });
    const json = `${JSON.stringify(summary, null, 2)}\n`;
    if (args.out) {
      writeFileSync(args.out, json);
    }
    process.stdout.write(json);
    if (summary.results.every((r) => r.infraError)) {
      process.exitCode = 1;
    }
  } finally {
    await session.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runCli();
}
