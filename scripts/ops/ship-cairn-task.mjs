#!/usr/bin/env node
// Run the only approved Cairn self-development landing path from inside a task worktree:
// changed-area e2e -> gate-e2e.json -> integrate-slice.mjs. This wrapper never merges directly.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const INTEGRATE = join(dirname(SCRIPT_PATH), 'integrate-slice.mjs');
const DEFAULT_HEAVY_WRAPPER = join(dirname(SCRIPT_PATH), 'heavy.sh');
const BASE_BRANCH = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'integration/local';
const STATE_HOME = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
const EVIDENCE = process.env.CAIRN_INTEGRATE_EVIDENCE ?? join(STATE_HOME, 'cairn', 'gate-evidence');
const INT_WT =
  process.env.CAIRN_INTEGRATE_WORKTREE ??
  '/home/xmon/Code/AgentProjects/cairn/.claude/worktrees/integration';
const LOCK =
  process.env.CAIRN_INTEGRATE_LOCK ?? '/home/xmon/.local/state/cairn-integration/integrate.lock';
const SKIP_INSTALL = process.env.CAIRN_SHIP_SKIP_INSTALL === '1';
const MAX_ATTEMPTS = 2;

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? process.cwd(),
    env: { ...process.env, ...(opts.env ?? {}) },
    encoding: 'utf8',
    timeout: opts.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    code: res.status ?? (res.error ? 124 : 1),
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
  };
}

function git(args, opts = {}) {
  return run('git', args, { timeout: 120_000, ...opts });
}

function gitOk(args, opts = {}) {
  const r = git(args, opts);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.out.slice(-1200)}`);
  }
  return r.out.trim();
}

function fail(message, detail = '') {
  console.error(
    JSON.stringify({
      shipped: false,
      reason: message,
      detail: detail.slice(-4000),
    }),
  );
  process.exit(1);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

export function resolveHeavyCommand() {
  const configured = process.env.CAIRN_HEAVY_WRAPPER;
  const wrapper = configured !== undefined ? configured.trim() : DEFAULT_HEAVY_WRAPPER;
  if (wrapper && existsSync(wrapper)) {
    return { cmd: wrapper, args: ['node', 'scripts/e2e-affected.mjs'] };
  }
  return { cmd: process.execPath, args: ['scripts/e2e-affected.mjs'] };
}

export function sharesGitCommonDir(dirA, dirB) {
  if (!existsSync(dirB)) return false;
  const a = git(['rev-parse', '--git-common-dir'], { cwd: dirA });
  const b = git(['rev-parse', '--git-common-dir'], { cwd: dirB });
  if (a.code !== 0 || b.code !== 0) return false;
  try {
    return realpathSync(resolve(dirA, a.out.trim())) === realpathSync(resolve(dirB, b.out.trim()));
  } catch {
    return false;
  }
}

export function resolveBaseRef(cwd, baseBranch = BASE_BRANCH, intWt = INT_WT) {
  const hasOrigin = git(['remote', 'get-url', 'origin'], { cwd }).code === 0;
  if (hasOrigin) {
    git(['fetch', 'origin'], { cwd });
  }
  const remoteRef = `origin/${baseBranch}`;
  const sameRepo = sharesGitCommonDir(cwd, intWt);
  if (
    !sameRepo &&
    hasOrigin &&
    git(['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`], { cwd }).code === 0
  ) {
    return remoteRef;
  }
  if (git(['rev-parse', '--verify', '--quiet', `${baseBranch}^{commit}`], { cwd }).code === 0) {
    return baseBranch;
  }
  if (git(['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`], { cwd }).code === 0) {
    return remoteRef;
  }
  fail(`base branch ${baseBranch} does not exist locally or on origin`);
}

function syncBranchToIntegrationRepo(cwd, intWt, branch, testedHead) {
  if (sharesGitCommonDir(cwd, intWt)) return;
  const fetched = git(['fetch', '--quiet', cwd, `+${testedHead}:refs/heads/${branch}`], {
    cwd: intWt,
  });
  if (fetched.code !== 0) {
    fail(
      `failed to sync ${branch} (${testedHead.slice(0, 9)}) into integration repo ${intWt}`,
      fetched.out,
    );
  }
}

const SKIP_NM_ENTRIES = new Set(['.pnpm', '.vite', '.vite-temp', '.vitest-cache']);
const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '.claude',
  'dist',
  'build',
  'target',
  'coverage',
  'release',
]);

function copyNodeModuleEntries(sourceNm, targetNm) {
  mkdirSync(targetNm, { recursive: true });
  const names = readdirSync(sourceNm).filter((name) => !SKIP_NM_ENTRIES.has(name));
  if (names.length === 0) return;
  const copied = spawnSync(
    'cp',
    ['-a', '--', ...names.map((name) => join(sourceNm, name)), `${targetNm}/`],
    {
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  if (copied.status !== 0) {
    throw new Error(`copying node_modules entries failed: ${copied.stderr ?? copied.stdout}`);
  }
}

function packageDirsWithNodeModules(root, dir = root, rel = '', depth = 0, out = []) {
  if (depth > 3) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_WALK_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    const nextRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (existsSync(join(abs, 'package.json')) && existsSync(join(abs, 'node_modules'))) {
      out.push(nextRel);
    }
    packageDirsWithNodeModules(root, abs, nextRel, depth + 1, out);
  }
  return out;
}

function populateNodeModulesFromDonor(donor, target) {
  const donorNm = join(donor, 'node_modules');
  const donorPnpm = join(donorNm, '.pnpm');
  if (!existsSync(donorPnpm)) return false;
  const targetNm = join(target, 'node_modules');
  mkdirSync(targetNm, { recursive: true });
  symlinkSync(realpathSync(donorPnpm), join(targetNm, '.pnpm'));
  copyNodeModuleEntries(donorNm, targetNm);
  for (const rel of packageDirsWithNodeModules(donor)) {
    const targetPkg = join(target, rel);
    if (!existsSync(targetPkg)) continue;
    copyNodeModuleEntries(join(donor, rel, 'node_modules'), join(targetPkg, 'node_modules'));
  }
  return true;
}

async function main() {
  const cwd = realpathSync(resolve(process.cwd()));
  let top;
  try {
    top = realpathSync(gitOk(['rev-parse', '--show-toplevel'], { cwd }));
  } catch (error) {
    fail('not inside a git worktree', String(error?.message ?? error));
  }
  if (top !== cwd) fail(`run from the task worktree root, not ${cwd}`);

  const branch = gitOk(['branch', '--show-current'], { cwd });
  if (!branch.startsWith('cairn/task-')) {
    fail(`current branch ${branch || '(detached)'} is not a Cairn task branch`);
  }
  const sessionId = branch.slice('cairn/task-'.length);
  const slice = (process.env.CAIRN_SHIP_SLICE ?? `cairn-task-${sessionId}`).replaceAll('/', '-');
  const evidenceDir = join(EVIDENCE, slice);
  mkdirSync(evidenceDir, { recursive: true });

  const dirty = gitOk(['status', '--porcelain=v1', '-uall'], { cwd });
  if (dirty !== '') {
    fail(
      'task worktree is dirty; commit the final task changes before rerunning ship-cairn-task.mjs',
      dirty,
    );
  }

  if (
    !SKIP_INSTALL &&
    existsSync(join(cwd, 'package.json')) &&
    !existsSync(join(cwd, 'node_modules'))
  ) {
    const donor = process.env.CAIRN_SHIP_DONOR_WORKTREE ?? INT_WT;
    if (existsSync(donor)) {
      try {
        populateNodeModulesFromDonor(donor, cwd);
      } catch (error) {
        fail(`could not reuse donor node_modules from ${donor}`, String(error?.message ?? error));
      }
    }
    if (!existsSync(join(cwd, 'node_modules'))) {
      const install = run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
        cwd,
        timeout: 15 * 60_000,
        env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
      });
      if (install.code !== 0) {
        fail('pnpm install --frozen-lockfile --ignore-scripts failed', install.out);
      }
    }
  }

  const heavy = resolveHeavyCommand();

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const baseRef = resolveBaseRef(cwd, BASE_BRANCH);
    const baseSha = gitOk(['merge-base', baseRef, 'HEAD'], { cwd });
    const e2eLog = join(evidenceDir, `e2e-attempt-${attempt}.log`);
    const port = await freePort();
    const e2e = run(heavy.cmd, heavy.args, {
      cwd,
      timeout: 25 * 60_000,
      env: {
        TMPDIR: process.env.TMPDIR ?? '/home/xmon/.cache/ctl',
        E2E_AFFECTED_FALLBACK_CORE: '1',
        CAIRN_LOCAL_HEAVY: '1',
        PREPUSH_BASE_SHA: baseSha,
        E2E_PORT: String(port),
      },
    });
    writeFileSync(e2eLog, e2e.out);
    if (e2e.code !== 0) {
      fail(`changed-area e2e failed on attempt ${attempt}; see ${e2eLog}`, e2e.out);
    }

    const testedHead = gitOk(['rev-parse', 'HEAD'], { cwd });
    writeFileSync(
      join(evidenceDir, 'gate-e2e.json'),
      `${JSON.stringify(
        {
          result: 'pass',
          head_sha: testedHead,
          base_ref: baseRef,
          merge_base: baseSha,
          evidence: e2eLog,
        },
        null,
        2,
      )}\n`,
    );
    syncBranchToIntegrationRepo(cwd, INT_WT, branch, testedHead);
    const integrated = run(
      process.execPath,
      [INTEGRATE, '--slice', slice, '--branch', branch, '--base', BASE_BRANCH],
      {
        cwd,
        timeout: 15 * 60_000,
        env: {
          CAIRN_INTEGRATE_WORKTREE: INT_WT,
          CAIRN_INTEGRATE_EVIDENCE: EVIDENCE,
          CAIRN_INTEGRATE_LOCK: LOCK,
          CAIRN_SHIP_BASE_BRANCH: BASE_BRANCH,
        },
      },
    );
    if (integrated.code === 0) {
      console.log(integrated.out.trim());
      console.log(
        JSON.stringify({
          shipped: true,
          slice,
          branch,
          base_ref: baseRef,
          attempts: attempt,
          head: testedHead,
          evidence: e2eLog,
        }),
      );
      process.exit(0);
    }
    const retryable =
      /not based on the current|ff-only merge failed|neither the reviewed head/i.test(
        integrated.out,
      );
    if (!retryable || attempt === MAX_ATTEMPTS) {
      fail('integrate-slice refused the task branch', integrated.out);
    }
    const nextBaseRef = resolveBaseRef(cwd, BASE_BRANCH);
    const rebase = git(['rebase', nextBaseRef], {
      cwd,
      timeout: 10 * 60_000,
    });
    if (rebase.code !== 0) {
      git(['rebase', '--abort'], { cwd });
      fail(
        `automatic rebase onto ${nextBaseRef} failed; resolve in this worktree and rerun ship-cairn-task.mjs`,
        rebase.out,
      );
    }
  }

  fail('ship-cairn-task ended without integrating');
}

const isMain =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH);
if (isMain) {
  await main();
}
