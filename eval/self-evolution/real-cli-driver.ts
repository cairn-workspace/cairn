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
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { skillState } from '../../apps/server/src/db/schema.js';
import { type CairnCliDriver, startCairnCliDriver } from '../harness/cairn-cli-driver.js';
import { isDoubaoModelSpec, resolveDoubaoBin } from '../harness/cli-model.js';
import {
  defaultRunDoubaoProcess,
  isTransientCliError,
  parseDoubaoStreamJson,
} from '../worker-tools/real-cli-driver.js';
import type {
  SelfEvolutionCase,
  SelfEvolutionCliCommandRecord,
  SelfEvolutionDryRunRecord,
  SelfEvolutionObservation,
  SelfEvolutionSkillSnapshot,
} from './schema.js';

export const DEFAULT_SELF_EVOLUTION_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_SHIM_PATH = resolve(HERE, 'cairn-cli-shim.ts');

export interface SelfEvolutionDriverSession {
  runTrial: (testCase: SelfEvolutionCase, repeatIndex: number) => Promise<SelfEvolutionObservation>;
  close: () => Promise<void>;
}

function normalizeDoubaoModelId(modelSpec: string): string {
  return isDoubaoModelSpec(modelSpec) ? modelSpec.slice('doubao/'.length) : modelSpec;
}

function seedSkillsOnServer(driver: CairnCliDriver, testCase: SelfEvolutionCase): void {
  const skillsRoot = driver.server.skillsDir;
  mkdirSync(skillsRoot, { recursive: true });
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

function writeCairnWrapper(binDir: string, driver: CairnCliDriver): void {
  mkdirSync(binDir, { recursive: true });
  const wrapper = join(binDir, 'cairn');
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `exec "${process.execPath}" --import tsx "${CLI_SHIM_PATH}" --home "${driver.homeDir}" "$@"`,
    '',
  ].join('\n');
  writeFileSync(wrapper, script, { mode: 0o755 });
}

function recordToolTelemetry(
  toolCalls: ReturnType<typeof parseDoubaoStreamJson>['toolCalls'],
  skillsDir: string,
  knownSkillsBeforeTurn: ReadonlySet<string>,
  cliCommands: SelfEvolutionCliCommandRecord[],
  dryRuns: SelfEvolutionDryRunRecord[],
  reusedSkillIds: Set<string>,
): void {
  const escapedRoot = skillsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scriptExecRe = new RegExp(
    `(?:${escapedRoot}/)?([A-Za-z0-9._-]+)/(scripts/[A-Za-z0-9._/-]+)`,
    'g',
  );
  const cliSkillRefRe = /\bcairn\s+skills\s+(?:get|file)\s+[^;\n]*?--id\s+([A-Za-z0-9._-]+)/i;

  for (const tc of toolCalls) {
    if (tc.name === 'run_command') {
      const cmd = String(tc.args.command ?? '');
      const exitCode = typeof tc.exitCode === 'number' ? tc.exitCode : tc.isError ? 1 : 0;
      const stdout = tc.stdout ?? '';
      const stderr = tc.stderr ?? '';
      if (/\bcairn\s+skills\b/.test(cmd) || /\bcairn\s+api\b/.test(cmd)) {
        cliCommands.push({ command: cmd, exitCode, stdout, stderr });
      }
      const refMatch = cliSkillRefRe.exec(cmd);
      if (refMatch?.[1] && knownSkillsBeforeTurn.has(refMatch[1])) {
        reusedSkillIds.add(refMatch[1]);
      }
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
          output: (stdout || stderr).slice(0, 500),
        });
        if (knownSkillsBeforeTurn.has(skillId)) {
          reusedSkillIds.add(skillId);
        }
      }
      if (/\bcairn\s+skills\s+ls\b/.test(cmd)) {
        for (const id of knownSkillsBeforeTurn) {
          if (stdout.includes(id)) reusedSkillIds.add(id);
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
  ].join('\n');

  const priorBlock =
    history.length > 0
      ? `\n\nPrevious conversation turns:\n${history
          .map((h, i) => `Turn ${i + 1} User: ${h.user}\nTurn ${i + 1} Assistant: ${h.assistant}`)
          .join('\n\n')}`
      : '';

  return `${preamble}${priorBlock}\n\nCurrent User Request:\n${currentTurn}`;
}

export async function createSelfEvolutionRealCliSession(opts: {
  model: string;
  timeoutMs?: number;
}): Promise<SelfEvolutionDriverSession> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const modelId = normalizeDoubaoModelId(opts.model);
  const bin = resolveDoubaoBin();

  return {
    async runTrial(testCase, repeatIndex) {
      const started = Date.now();
      let driver: CairnCliDriver | null = null;
      const sandboxRoot = mkdtempSync(join(tmpdir(), `cairn-se-live-${testCase.id}-`));
      const binDir = join(sandboxRoot, 'bin');
      const cliCommands: SelfEvolutionCliCommandRecord[] = [];
      const dryRuns: SelfEvolutionDryRunRecord[] = [];
      const reusedSkillIds = new Set<string>();
      const history: Array<{ user: string; assistant: string }> = [];

      try {
        driver = await startCairnCliDriver();
        seedSkillsOnServer(driver, testCase);
        writeCairnWrapper(binDir, driver);
        const initialSkills = readSkillsSnapshot(driver);

        const basePath = process.env.PATH ?? '';
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${binDir}${delimiter}${basePath}`,
          CAIRN_HOME: driver.homeDir,
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        };

        let lastReply = '';
        let infraError: string | undefined;

        for (let turnIndex = 0; turnIndex < testCase.turns.length; turnIndex += 1) {
          const knownBefore = new Set(readSkillsSnapshot(driver).map((s) => s.id));
          const prompt = buildTurnPrompt(
            testCase,
            turnIndex,
            driver.server.skillsDir,
            binDir,
            history,
          );
          const args = [
            '-C',
            sandboxRoot,
            '--model',
            modelId,
            '--output-format',
            'stream-json',
            '--permission-mode',
            'always_allow',
            '-p',
            '-',
          ];

          let parsed = parseDoubaoStreamJson('');
          let turnError: string | undefined;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const proc = await defaultRunDoubaoProcess({
                bin,
                args,
                cwd: sandboxRoot,
                env: childEnv,
                prompt,
                timeoutMs,
              });
              parsed = parseDoubaoStreamJson(proc.stdout);
              const combinedErr = `${proc.stderr}\n${parsed.errorDetail ?? ''}`.trim();
              if (proc.timedOut) {
                turnError = `doubao timed out after ${timeoutMs}ms on turn ${turnIndex + 1}`;
                break;
              }
              if (proc.exitCode === 0 && !parsed.isError) {
                turnError = undefined;
                break;
              }
              turnError =
                parsed.errorDetail ??
                `doubao exited with code ${String(proc.exitCode)}: ${combinedErr.slice(-300)}`;
              if (attempt === 0 && isTransientCliError(combinedErr)) {
                await new Promise((r) => setTimeout(r, 2_000));
                continue;
              }
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              turnError = msg;
              if (attempt === 0 && isTransientCliError(msg)) {
                await new Promise((r) => setTimeout(r, 2_000));
                continue;
              }
              break;
            }
          }

          recordToolTelemetry(
            parsed.toolCalls,
            driver.server.skillsDir,
            knownBefore,
            cliCommands,
            dryRuns,
            reusedSkillIds,
          );
          if (parsed.finalResponse) {
            lastReply = parsed.finalResponse;
            history.push({
              user: testCase.turns[turnIndex] ?? '',
              assistant: parsed.finalResponse,
            });
          }
          if (turnError) {
            infraError = turnError;
            break;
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
          actualModel: opts.model,
          ...(infraError !== undefined ? { infraError } : {}),
          durationMs: Date.now() - started,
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
          actualModel: opts.model,
          infraError: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - started,
        };
      } finally {
        if (driver) await driver.close();
        rmSync(sandboxRoot, { recursive: true, force: true });
      }
    },
    async close() {},
  };
}
