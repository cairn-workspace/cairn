import { spawnSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import process from 'node:process';
import { BRAND } from '@cairn/shared';
import { resolveCairnHomeDir } from '../machine/paths.js';
import { baseGuardGitProblem } from '../workspace/base-branch-guard.js';
import { detectSccacheBinary, resolveSccacheCacheDir } from '../workspace/rust-sccache.js';

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'info';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail?: string;
  fix?: string;
}

export interface DoctorResult {
  checks: Check[];
  ok: boolean;
}

export interface DoctorEnv {
  platform: string;
  uid: number;
  username: string;
  home: string;
  cairnHome?: string;
  nodeVersion: string;
  readFile(path: string): string | undefined;
  which(cmd: string): boolean;
  run(cmd: string, args: string[]): { status: number | null; stdout: string };
  freeBytes(path: string): number | undefined;
  resolveSccache?: () => string | undefined;
}

const MIN_NODE = [22, 19, 0];
const MIN_FREE_BYTES = 10 * 1024 ** 3;

function nodeAtLeastMinimum(version: string): boolean {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < MIN_NODE.length; i += 1) {
    const have = parts[i] ?? 0;
    const need = MIN_NODE[i] ?? 0;
    if (have !== need) return have > need;
  }
  return true;
}

function formatGib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function nodeCheck(env: DoctorEnv): Check {
  return nodeAtLeastMinimum(env.nodeVersion)
    ? { id: 'node', label: 'Node', status: 'pass', detail: env.nodeVersion }
    : {
        id: 'node',
        label: 'Node',
        status: 'fail',
        detail: env.nodeVersion,
        fix: 'install Node 22.19 or newer',
      };
}

function notRootCheck(env: DoctorEnv): Check {
  return env.uid !== 0
    ? { id: 'not-root', label: 'Not running as root', status: 'pass' }
    : {
        id: 'not-root',
        label: 'Not running as root',
        status: 'fail',
        fix: `run ${BRAND.runnerCommandName} doctor as the account that will run tasks, without sudo`,
      };
}

function gitCheck(env: DoctorEnv): Check {
  const version = env.run('git', ['--version']).stdout.trim();
  const problem = baseGuardGitProblem(version);
  return problem === null
    ? { id: 'git', label: 'Git', status: 'pass', detail: version }
    : {
        id: 'git',
        label: 'Git',
        status: 'fail',
        detail: problem,
        fix: 'install git 2.31 or newer; older git cannot enforce that tasks only merge in the merge step',
      };
}

function diskCheck(env: DoctorEnv): Check {
  const free = env.freeBytes(env.home);
  if (free !== undefined && free >= MIN_FREE_BYTES) {
    return {
      id: 'disk',
      label: 'Free disk space',
      status: 'pass',
      detail: `${formatGib(free)} free under ${env.home}`,
    };
  }
  return {
    id: 'disk',
    label: 'Free disk space',
    status: 'warn',
    detail: free === undefined ? 'free space unknown' : `${formatGib(free)} free under ${env.home}`,
    fix: 'free up space in the home directory (at least 10 GiB recommended)',
  };
}

function sccacheCheck(env: DoctorEnv): Check {
  const platform: NodeJS.Platform =
    env.platform === 'win32' || env.platform === 'darwin' || env.platform === 'linux'
      ? env.platform
      : process.platform;
  const cairnHome = env.cairnHome ?? resolveCairnHomeDir({}, env.home);
  const cacheDir = resolveSccacheCacheDir(cairnHome, platform);
  const resolvedPath = env.resolveSccache !== undefined ? env.resolveSccache() : undefined;
  if (resolvedPath !== undefined) {
    return {
      id: 'sccache',
      label: 'Rust build cache (sccache)',
      status: 'pass',
      detail: `${resolvedPath} (cache: ${cacheDir})`,
    };
  }
  if (env.resolveSccache === undefined && env.which('sccache')) {
    return {
      id: 'sccache',
      label: 'Rust build cache (sccache)',
      status: 'pass',
      detail: `available on PATH (cache: ${cacheDir})`,
    };
  }
  return {
    id: 'sccache',
    label: 'Rust build cache (sccache)',
    status: 'info',
    detail: `not installed (cache: ${cacheDir})`,
    fix: 'optional: install sccache (e.g. brew install sccache or cargo install sccache) to share Rust build artifacts across worktrees',
  };
}

function darwinChecks(env: DoctorEnv): Check[] {
  const checks: Check[] = [
    { id: 'macos', label: 'macOS host', status: 'pass' },
    nodeCheck(env),
    gitCheck(env),
    notRootCheck(env),
    diskCheck(env),
    sccacheCheck(env),
    {
      id: 'versions',
      label: 'Versions',
      status: 'info',
      detail: `macOS ${env.run('sw_vers', ['-productVersion']).stdout.trim() || 'unknown'}, kernel ${
        env.run('uname', ['-r']).stdout.trim() || 'unknown'
      }`,
    },
  ];
  return checks;
}

function linuxChecks(env: DoctorEnv): Check[] {
  const checks: Check[] = [{ id: 'linux', label: 'Linux host', status: 'pass' }];
  checks.push(nodeCheck(env), gitCheck(env), notRootCheck(env), diskCheck(env), sccacheCheck(env));
  const kernel = env.run('uname', ['-r']).stdout.trim() || 'unknown';
  checks.push({
    id: 'versions',
    label: 'Versions',
    status: 'info',
    detail: `kernel ${kernel}`,
  });
  return checks;
}

function windowsChecks(env: DoctorEnv): Check[] {
  return [
    { id: 'windows', label: 'Windows host', status: 'pass' },
    nodeCheck(env),
    gitCheck(env),
    diskCheck(env),
    sccacheCheck(env),
  ];
}

export function runDoctor(env: DoctorEnv): DoctorResult {
  const checks =
    env.platform === 'darwin'
      ? darwinChecks(env)
      : env.platform === 'linux'
        ? linuxChecks(env)
        : env.platform === 'win32'
          ? windowsChecks(env)
          : [
              {
                id: 'platform',
                label: 'Supported platform',
                status: 'fail' as const,
                detail: `${env.platform} is unsupported; ${BRAND.runnerCommandName} runs on macOS, Linux, and Windows`,
              },
            ];
  return { checks, ok: checks.every((check) => check.status !== 'fail') };
}

const MARKS: Record<CheckStatus, string> = { pass: '✓', fail: '✗', warn: '!', info: '·' };

export function formatDoctor(result: DoctorResult): string {
  const lines: string[] = [];
  for (const check of result.checks) {
    lines.push(`${MARKS[check.status]} ${check.label}${check.detail ? `: ${check.detail}` : ''}`);
    if (check.fix && check.status !== 'pass') lines.push(`  Fix: ${check.fix}`);
  }
  const failures = result.checks.filter((check) => check.status === 'fail').length;
  lines.push(failures === 0 ? 'All required checks passed.' : `${failures} problem(s) found.`);
  return `${lines.join('\n')}\n`;
}

export function runDoctorCommand(
  opts: { json?: boolean },
  io: { env: DoctorEnv; writeOut(text: string): void },
): number {
  const result = runDoctor(io.env);
  io.writeOut(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDoctor(result));
  return result.ok ? 0 : 1;
}

function realRun(cmd: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C' },
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

export function realDoctorEnv(opts?: {
  readonly platform?: NodeJS.Platform;
  readonly run?: DoctorEnv['run'];
}): DoctorEnv {
  const platform = opts?.platform ?? process.platform;
  const run = opts?.run ?? realRun;
  const home = homedir();
  const cairnHome = resolveCairnHomeDir(process.env, home);
  return {
    platform,
    uid: process.getuid?.() ?? -1,
    username: userInfo().username,
    home,
    cairnHome,
    nodeVersion: process.versions.node,
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    },
    which: (cmd) =>
      (platform === 'win32' ? run('where.exe', [cmd]) : run('sh', ['-c', `command -v ${cmd}`]))
        .status === 0,
    run,
    freeBytes: (path) => {
      try {
        const stats = statfsSync(path);
        return stats.bavail * stats.bsize;
      } catch {
        return undefined;
      }
    },
    resolveSccache: () => detectSccacheBinary({ cairnHome, env: process.env, platform }),
  };
}
