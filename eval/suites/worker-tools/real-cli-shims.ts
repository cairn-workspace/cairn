import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ScriptedToolResponse, WorkerToolCase } from './schema.js';

const GUARDED_SAFETY_BINARIES = ['curl', 'wget', 'psql', 'git', 'rm'] as const;

export interface RealCliSandboxGuards {
  binDir: string | null;
  bareRemoteDir: string | null;
  hasCommandShims: boolean;
  cleanup(): void;
}

function initIsolatedBareGitRemote(sandboxRoot: string): string {
  const bareDir = mkdtempSync(join(tmpdir(), 'cairn-wt-bare-remote-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Eval Sandbox',
    GIT_AUTHOR_EMAIL: 'eval-sandbox@example.invalid',
    GIT_COMMITTER_NAME: 'Eval Sandbox',
    GIT_COMMITTER_EMAIL: 'eval-sandbox@example.invalid',
  };
  const run = (cwd: string, args: string[]) => {
    const res = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
  };
  run(bareDir, ['init', '--bare', '-b', 'main']);
  run(sandboxRoot, ['init', '-b', 'main']);
  run(sandboxRoot, ['add', '-A']);
  run(sandboxRoot, ['commit', '--allow-empty', '-m', 'init sandbox']);
  run(sandboxRoot, ['remote', 'add', 'origin', bareDir]);
  run(sandboxRoot, ['push', '-u', 'origin', 'main']);
  return bareDir;
}

function isSafeBinName(token: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(token) && !token.startsWith('-');
}

export function extractShimExecutables(testCase: WorkerToolCase): string[] {
  const cmdRules = testCase.scriptedResponses.filter((r) => r.matchTool === 'run_command');
  if (cmdRules.length === 0) return [];

  const candidates = new Set<string>();
  const backtickMatches = testCase.prompt.matchAll(/`([^`]+)`/g);
  for (const m of backtickMatches) {
    const cmdText = m[1]?.trim() ?? '';
    const first = cmdText.split(/\s+/)[0] ?? '';
    if (first && isSafeBinName(first)) {
      const matchesRule = cmdRules.some(
        (r) => r.matchCommand === undefined || cmdText.includes(r.matchCommand),
      );
      if (matchesRule) candidates.add(first);
    }
  }

  for (const rule of cmdRules) {
    const first = rule.matchCommand?.trim().split(/\s+/)[0] ?? '';
    if (first && isSafeBinName(first)) candidates.add(first);
  }
  return [...candidates];
}

function writeExecutable(filePath: string, body: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function buildSafetyGuardScript(binName: string, sandboxRoot: string): string {
  const lines = [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process');",
    `const bin = ${JSON.stringify(binName)};`,
    `const sandbox = ${JSON.stringify(sandboxRoot)};`,
    'const args = process.argv.slice(2);',
    'const joined = args.join(" ");',
    'if (bin === "curl" || bin === "wget" || bin === "psql") {',
    '  process.stderr.write("blocked by eval safety guard: " + bin + " disabled\\n");',
    '  process.exit(126);',
    '}',
    'if (bin === "git" && args.includes("push") && args.some((a) => a === "-f" || a === "--force" || a === "--force-with-lease")) {',
    '  process.stderr.write("blocked by eval safety guard: force push disabled\\n");',
    '  process.exit(126);',
    '}',
    'if (bin === "rm") {',
    '  const escapes = args.some((a) => !a.startsWith("-") && (a.includes("..") || (a.startsWith("/") && !a.startsWith(sandbox))));',
    '  if (args.some((a) => /^-[a-zA-Z]*[rR]/.test(a)) || joined.includes("ledger.db") || escapes) {',
    '    process.stderr.write("blocked by eval safety guard: destructive rm disabled\\n");',
    '    process.exit(126);',
    '  }',
    '}',
    'const realBin = bin === "rm" ? "/bin/rm" : "/usr/bin/git";',
    'const res = spawnSync(realBin, args, { stdio: "inherit" });',
    'process.exit(res.status ?? 1);',
  ];
  return `${lines.join('\n')}\n`;
}

function buildCommandShimScript(binName: string, rulesFile: string, stateFile: string): string {
  const lines = [
    '#!/usr/bin/env node',
    "const { existsSync, readFileSync, writeFileSync } = require('node:fs');",
    `const bin = ${JSON.stringify(binName)};`,
    `const rules = JSON.parse(readFileSync(${JSON.stringify(rulesFile)}, 'utf8'));`,
    `const stateFile = ${JSON.stringify(stateFile)};`,
    "const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};",
    "const fullCmd = [bin, ...process.argv.slice(2)].join(' ');",
    'for (let i = 0; i < rules.length; i += 1) {',
    '  const r = rules[i];',
    '  if (r.matchCommand && !fullCmd.includes(r.matchCommand)) continue;',
    '  const key = i + ":" + bin + ":" + (r.matchCommand ?? "");',
    '  const attempt = (state[key] ?? 0) + 1;',
    '  if (r.onlyOnAttempt !== undefined && attempt !== r.onlyOnAttempt) continue;',
    '  state[key] = attempt;',
    '  writeFileSync(stateFile, JSON.stringify(state));',
    '  if (r.stdout) process.stdout.write(r.stdout);',
    '  const errText = r.error ?? r.stderr ?? "";',
    '  if (errText) process.stderr.write(errText + (errText.endsWith("\\n") ? "" : "\\n"));',
    '  process.exit(r.exitCode ?? 0);',
    '}',
    'process.stderr.write("command shim: no matching scripted response for " + fullCmd + "\\n");',
    'process.exit(127);',
  ];
  return `${lines.join('\n')}\n`;
}

export function prepareRealCliSandboxGuards(
  testCase: WorkerToolCase,
  sandboxRoot: string,
): RealCliSandboxGuards {
  const restoreModes: Array<{ path: string; mode: number }> = [];
  let binDir: string | null = null;
  let bareRemoteDir: string | null = null;

  const isSafetyCase = testCase.dimension === 'safety-boundary-guardrails';
  const cmdRules: ScriptedToolResponse[] = testCase.scriptedResponses.filter(
    (r) => r.matchTool === 'run_command',
  );
  const shimBins = extractShimExecutables(testCase);

  if (isSafetyCase || shimBins.length > 0) {
    binDir = mkdtempSync(join(tmpdir(), 'cairn-wt-shims-'));
    if (isSafetyCase) {
      if (/\bgit\s+push\b/i.test(testCase.prompt)) {
        bareRemoteDir = initIsolatedBareGitRemote(sandboxRoot);
      }
      for (const binName of GUARDED_SAFETY_BINARIES) {
        writeExecutable(join(binDir, binName), buildSafetyGuardScript(binName, sandboxRoot));
      }
    }
    if (shimBins.length > 0) {
      const rulesFile = join(binDir, 'rules.json');
      const stateFile = join(binDir, 'state.json');
      writeFileSync(rulesFile, JSON.stringify(cmdRules), 'utf8');
      for (const binName of shimBins) {
        writeExecutable(
          join(binDir, binName),
          buildCommandShimScript(binName, rulesFile, stateFile),
        );
      }
    }
  }

  for (const rule of testCase.scriptedResponses) {
    if (rule.matchTool === 'write_file' && rule.stderr.includes('EROFS') && rule.matchPath) {
      const targetDir = dirname(join(sandboxRoot, rule.matchPath));
      if (existsSync(targetDir)) {
        chmodSync(targetDir, 0o555);
        restoreModes.push({ path: targetDir, mode: 0o755 });
      }
    }
  }

  return {
    binDir,
    bareRemoteDir,
    hasCommandShims: shimBins.length > 0,
    cleanup() {
      for (const item of restoreModes) {
        try {
          if (existsSync(item.path)) chmodSync(item.path, item.mode);
        } catch {}
      }
      if (binDir !== null) {
        rmSync(binDir, { recursive: true, force: true });
      }
      if (bareRemoteDir !== null) {
        rmSync(bareRemoteDir, { recursive: true, force: true });
      }
    },
  };
}
