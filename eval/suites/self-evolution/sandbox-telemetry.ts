import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { skillState } from '../../../apps/server/src/db/schema.js';
import type { AcpStreamRecordPart } from '../../../packages/oar-runtime/src/harnesses/acp/index.js';
import type { CairnCliDriver } from '../../harness/cairn-cli-driver.js';
import type { ParsedAcpTrialStream } from '../worker-tools/real-cli-acp.js';
import type {
  SelfEvolutionCase,
  SelfEvolutionCliCommandRecord,
  SelfEvolutionDryRunRecord,
  SelfEvolutionSkillSnapshot,
} from './schema.js';

export function resetAndSeedSkillsOnServer(
  driver: CairnCliDriver,
  testCase: SelfEvolutionCase,
): void {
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

export function readSkillsSnapshot(driver: CairnCliDriver): SelfEvolutionSkillSnapshot[] {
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

export function recordToolTelemetry(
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

export function buildTurnPrompt(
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
