import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type CairnCliDriver, startCairnCliDriver } from '../harness/cairn-cli-driver.js';
import type {
  SelfEvolutionCase,
  SelfEvolutionCliCommandRecord,
  SelfEvolutionDryRunRecord,
  SelfEvolutionObservation,
  SelfEvolutionSkillSnapshot,
} from './schema.js';

export const DEFAULT_SELF_EVOLUTION_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';

export interface SelfEvolutionDriverSession {
  runTrial: (testCase: SelfEvolutionCase, repeatIndex: number) => Promise<SelfEvolutionObservation>;
  close: () => Promise<void>;
}

function readSkillsSnapshot(homeDir: string): SelfEvolutionSkillSnapshot[] {
  const skillsRoot = join(homeDir, 'skills');
  if (!existsSync(skillsRoot)) return [];
  const snapshots: SelfEvolutionSkillSnapshot[] = [];
  for (const entry of readdirSync(skillsRoot).sort()) {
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
    const historyDir = join(dir, '.history');
    const historyCount =
      existsSync(historyDir) && statSync(historyDir).isDirectory()
        ? readdirSync(historyDir).length
        : 0;
    const lockPath = join(dir, '.lock');
    snapshots.push({
      id: entry,
      skillMd,
      scripts,
      versionCount: 1 + historyCount,
      locked: existsSync(lockPath),
    });
  }
  return snapshots;
}

export async function createSelfEvolutionRealCliSession(opts: {
  model: string;
  timeoutMs?: number;
}): Promise<SelfEvolutionDriverSession> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return {
    async runTrial(testCase, repeatIndex) {
      const started = Date.now();
      let driver: CairnCliDriver | null = null;
      const cliCommands: SelfEvolutionCliCommandRecord[] = [];
      const dryRuns: SelfEvolutionDryRunRecord[] = [];
      const reusedSkillIds: string[] = [];
      try {
        driver = await startCairnCliDriver();
        const initialSkills: SelfEvolutionSkillSnapshot[] = testCase.initialSkills.map((s) => ({
          id: s.id,
          skillMd: s.skillMd,
          scripts: s.scripts,
          versionCount: s.versionCount,
          locked: s.locked,
        }));
        let lastReply = '';
        for (const prompt of testCase.turns) {
          const res = await driver.chat(prompt, { wait: true, timeoutMs, json: true });
          cliCommands.push({
            command: 'cairn chat --wait',
            exitCode: res.code,
            stdout: res.stdout,
            stderr: res.stderr,
          });
          lastReply = res.stdout.trim();
        }
        const finalSkills = readSkillsSnapshot(driver.homeDir);
        return {
          finalResponse: lastReply,
          initialSkills,
          finalSkills,
          cliCommands,
          dryRuns,
          reusedSkillIds,
          turnCount: testCase.turns.length,
          repeatIndex,
          actualModel: opts.model,
          durationMs: Date.now() - started,
        };
      } catch (err) {
        return {
          finalResponse: '',
          initialSkills: [],
          finalSkills: [],
          cliCommands,
          dryRuns,
          reusedSkillIds,
          turnCount: testCase.turns.length,
          repeatIndex,
          actualModel: opts.model,
          infraError: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - started,
        };
      } finally {
        if (driver) await driver.close();
      }
    },
    async close() {},
  };
}
