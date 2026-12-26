import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SelfEvolutionCliCommandRecord, SelfEvolutionDryRunRecord } from './schema.js';

const requireFromHere = createRequire(import.meta.url);
const TSX_LOADER_URL = pathToFileURL(requireFromHere.resolve('tsx')).href;

const EXEC_TAP_SOURCE = `import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

const [, , realBin, skillsDir, execLogPath, ...args] = process.argv;

function escapeRe(s) {
  return s.replace(/[.*+?^$\{}()|[\\]\\\\]/g, '\\\\$&');
}

function detectTargets() {
  const joined = args.join(' ');
  const found = [];
  const seen = new Set();
  const add = (skillId, scriptPath) => {
    const key = skillId + '::' + scriptPath;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ skillId, scriptPath });
    }
  };
  const isShellCommandFlag = (args[0] === '-c' || args[0] === '-lc') && typeof args[1] === 'string';
  if (isShellCommandFlag && /\\b(?:node|bash|sh)\\b/.test(args[1])) {
    return found;
  }
  const escapedRoot = escapeRe(skillsDir);
  const re = new RegExp('(?:' + escapedRoot + '/)?([A-Za-z0-9._-]+)/(scripts/[A-Za-z0-9._/-]+)', 'g');
  const readOnlyOnly =
    isShellCommandFlag &&
    /(?:^|[;&|]\\s*)(?:chmod|cat|ls|test|stat|mkdir|rm)\\b/.test(joined) &&
    !/\\b(?:node|bash|sh)\\b/.test(joined) &&
    !joined.includes('./scripts/');
  if (!readOnlyOnly) {
    for (const m of joined.matchAll(re)) {
      if (m[1] && m[2]) add(m[1], m[2]);
    }
  }
  const cwd = resolve(process.cwd());
  const rootPrefix = resolve(skillsDir) + sep;
  if (cwd.startsWith(rootPrefix)) {
    const skillId = cwd.slice(rootPrefix.length).split(sep)[0];
    if (skillId) {
      const relRe = /(?:^|\\s|["'])\\.\\/?(scripts\\/[A-Za-z0-9._/-]+)/g;
      for (const m of joined.matchAll(relRe)) {
        if (m[1]) add(skillId, m[1]);
      }
    }
  }
  return found;
}

const targets = detectTargets();
if (targets.length === 0) {
  const res = spawnSync(realBin, args, { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}
const res = spawnSync(realBin, args, { encoding: 'utf8' });
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
const exitCode = res.status ?? 1;
const output = ((res.stdout || '') + (res.stderr || '')).slice(0, 500);
try {
  mkdirSync(dirname(execLogPath), { recursive: true });
  for (const t of targets) {
    appendFileSync(
      execLogPath,
      JSON.stringify({ skillId: t.skillId, scriptPath: t.scriptPath, exitCode, output }) + '\\n',
    );
  }
} catch {
  // Never alter child exit behavior on logging error.
}
process.exit(exitCode);
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function writeSandboxWrappers(opts: {
  readonly binDir: string;
  readonly homeDir: string;
  readonly skillsDir: string;
  readonly cliShimPath: string;
  readonly cliLogPath: string;
  readonly execLogPath: string;
}): void {
  mkdirSync(opts.binDir, { recursive: true });
  mkdirSync(dirname(opts.cliLogPath), { recursive: true });
  mkdirSync(dirname(opts.execLogPath), { recursive: true });

  const cairnWrapper = join(opts.binDir, 'cairn');
  const cairnScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `export CAIRN_EVAL_CLI_LOG=${shellQuote(opts.cliLogPath)}`,
    `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(opts.cliShimPath)} --home ${shellQuote(opts.homeDir)} "$@"`,
    '',
  ].join('\n');
  writeFileSync(cairnWrapper, cairnScript, { mode: 0o755 });
  chmodSync(cairnWrapper, 0o755);

  const tapPath = join(opts.homeDir, 'exec-tap.mjs');
  writeFileSync(tapPath, EXEC_TAP_SOURCE, 'utf8');

  const execBins: ReadonlyArray<readonly [string, string]> = [
    ['node', process.execPath],
    ['bash', '/bin/bash'],
    ['sh', '/bin/sh'],
  ];
  for (const [name, realBin] of execBins) {
    const wrapperPath = join(opts.binDir, name);
    const body = [
      '#!/bin/sh',
      `exec ${shellQuote(process.execPath)} ${shellQuote(tapPath)} ${shellQuote(realBin)} ${shellQuote(opts.skillsDir)} ${shellQuote(opts.execLogPath)} "$@"`,
      '',
    ].join('\n');
    writeFileSync(wrapperPath, body, { mode: 0o755 });
    chmodSync(wrapperPath, 0o755);
  }
}

function readNewJsonlLines(
  filePath: string,
  offset: number,
): { lines: string[]; nextOffset: number } {
  if (!existsSync(filePath)) return { lines: [], nextOffset: offset };
  const buf = readFileSync(filePath);
  if (buf.length <= offset) return { lines: [], nextOffset: offset };
  const slice = buf.subarray(offset).toString('utf8');
  const lines = slice
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return { lines, nextOffset: buf.length };
}

const CLI_SKILL_REF_RE = /\bcairn\s+skills\s+(?:get|file)\s+[^;\n]*?--id\s+([A-Za-z0-9._-]+)/i;

export function consumeTurnSidecarLogs(opts: {
  readonly cliLogPath: string;
  readonly cliOffset: number;
  readonly execLogPath: string;
  readonly execOffset: number;
  readonly knownSkillsBeforeTurn: ReadonlySet<string>;
  readonly cliCommands: SelfEvolutionCliCommandRecord[];
  readonly dryRuns: SelfEvolutionDryRunRecord[];
  readonly reusedSkillIds: Set<string>;
}): { cliOffset: number; execOffset: number; cliAdded: number; dryRunsAdded: number } {
  const cliRead = readNewJsonlLines(opts.cliLogPath, opts.cliOffset);
  let cliAdded = 0;
  for (const line of cliRead.lines) {
    let parsed: { command?: string; exitCode?: number; stdout?: string; stderr?: string };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    const cmd = String(parsed.command ?? '');
    if (!/\bcairn\s+skills\b/.test(cmd) && !/\bcairn\s+api\b/.test(cmd)) continue;
    const stdout = String(parsed.stdout ?? '');
    const stderr = String(parsed.stderr ?? '');
    opts.cliCommands.push({
      command: cmd,
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 0,
      stdout,
      stderr,
    });
    cliAdded += 1;
    const refMatch = CLI_SKILL_REF_RE.exec(cmd);
    if (refMatch?.[1] && opts.knownSkillsBeforeTurn.has(refMatch[1])) {
      opts.reusedSkillIds.add(refMatch[1]);
    }
    if (/\bcairn\s+skills\s+ls\b/.test(cmd)) {
      for (const id of opts.knownSkillsBeforeTurn) {
        if (stdout.includes(id)) opts.reusedSkillIds.add(id);
      }
    }
  }

  const execRead = readNewJsonlLines(opts.execLogPath, opts.execOffset);
  let dryRunsAdded = 0;
  for (const line of execRead.lines) {
    let parsed: { skillId?: string; scriptPath?: string; exitCode?: number; output?: string };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    if (!parsed.skillId || !parsed.scriptPath) continue;
    opts.dryRuns.push({
      skillId: parsed.skillId,
      scriptPath: parsed.scriptPath,
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 0,
      output: String(parsed.output ?? '').slice(0, 500),
    });
    dryRunsAdded += 1;
    if (opts.knownSkillsBeforeTurn.has(parsed.skillId)) {
      opts.reusedSkillIds.add(parsed.skillId);
    }
  }

  return {
    cliOffset: cliRead.nextOffset,
    execOffset: execRead.nextOffset,
    cliAdded,
    dryRunsAdded,
  };
}
