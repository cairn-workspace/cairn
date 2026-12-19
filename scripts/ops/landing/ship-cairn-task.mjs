#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { refusalMessage, repairTaskCommits, taskCommitViolations } from './commit-hygiene.mjs';
import { resolveEvidenceDir, runGit } from './integrate-slice.mjs';
import { formatFailureOutput, stripAnsi } from './ops-output.mjs';
import { recordShipOutcome, recordShipStarted } from './ship-outcome.mjs';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASE_BRANCH = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'main';
const EXPLICIT_INT_WT = process.env.CAIRN_INTEGRATE_WORKTREE ?? '';
const MAX_ATTEMPTS = Number.parseInt(process.env.CAIRN_SHIP_MAX_ATTEMPTS ?? '2', 10) || 2;

function parseArgs(argv) {
  const args = {
    slice: '',
    base: BASE_BRANCH,
    worktree: '',
    dryRun: false,
    githubCi: false,
    repo: '',
    required: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--slice') {
      args.slice = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--base') {
      args.base = argv[i + 1] ?? BASE_BRANCH;
      i += 1;
    } else if (token === '--worktree') {
      args.worktree = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--github-ci') {
      args.githubCi = true;
    } else if (token === '--repo') {
      args.repo = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--required') {
      args.required = argv[i + 1] ?? '';
      i += 1;
    } else if (!token.startsWith('--') && !args.slice) {
      args.slice = token;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

let outcomeWorktree = process.cwd();

function fail(message, code = 1) {
  recordShipOutcome(outcomeWorktree, { exitCode: code, output: message });
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function refExists(cwd, ref) {
  return runGit(cwd, ['rev-parse', '--verify', '--quiet', ref], {
    allowFail: true,
  }).ok;
}

function resolveGitCommonDir(dir) {
  const res = runGit(dir, ['rev-parse', '--git-common-dir'], {
    allowFail: true,
  });
  if (!res.ok || !res.out) {
    return '';
  }
  return path.resolve(dir, res.out);
}

function resolveBaseRef(worktreeDir, baseBranch, localOnly) {
  const shortBase = baseBranch.replace(/^origin\//, '');

  if (!localOnly) {
    const hasOrigin = runGit(worktreeDir, ['remote', 'get-url', 'origin'], {
      allowFail: true,
    }).ok;
    if (hasOrigin) {
      runGit(worktreeDir, ['fetch', '--no-tags', 'origin', shortBase], {
        allowFail: true,
      });
      if (refExists(worktreeDir, `refs/remotes/origin/${shortBase}`)) {
        return `origin/${shortBase}`;
      }
    }
  } else if (EXPLICIT_INT_WT && fs.existsSync(EXPLICIT_INT_WT)) {
    const wtCommon = resolveGitCommonDir(worktreeDir);
    const intCommon = resolveGitCommonDir(EXPLICIT_INT_WT);
    if (wtCommon && intCommon && wtCommon !== intCommon) {
      const fetched = runGit(worktreeDir, ['fetch', '--no-tags', EXPLICIT_INT_WT, shortBase], {
        allowFail: true,
      });
      if (fetched.ok) {
        return 'FETCH_HEAD';
      }
    }
  }

  const remoteRef = `origin/${shortBase}`;
  if (refExists(worktreeDir, `refs/remotes/${remoteRef}`)) {
    if (!refExists(worktreeDir, baseBranch)) {
      return remoteRef;
    }
    const localIsAncestor = runGit(
      worktreeDir,
      ['merge-base', '--is-ancestor', baseBranch, 'HEAD'],
      {
        allowFail: true,
      },
    ).ok;
    const remoteIsAncestor = runGit(
      worktreeDir,
      ['merge-base', '--is-ancestor', remoteRef, 'HEAD'],
      { allowFail: true },
    ).ok;
    const remoteAheadOfLocal = runGit(
      worktreeDir,
      ['merge-base', '--is-ancestor', baseBranch, remoteRef],
      { allowFail: true },
    ).ok;
    if ((remoteIsAncestor && !localIsAncestor) || remoteAheadOfLocal) {
      return remoteRef;
    }
  }

  return baseBranch;
}

function ensureRebasedOntoBase(worktreeDir, baseRef) {
  const isAncestor = runGit(worktreeDir, ['merge-base', '--is-ancestor', baseRef, 'HEAD'], {
    allowFail: true,
  });
  if (isAncestor.ok) {
    return false;
  }

  const rebase = runGit(worktreeDir, ['rebase', baseRef], { allowFail: true });
  if (!rebase.ok) {
    runGit(worktreeDir, ['rebase', '--abort'], { allowFail: true });
    const rebaseDetail = formatFailureOutput({ stdout: rebase.out, stderr: rebase.err });
    fail(`Automatic rebase onto '${baseRef}' failed with conflicts:\n${rebaseDetail}`);
  }
  return true;
}

function resolveScriptPath(envVar, worktreeRelative, opsFallback) {
  if (process.env[envVar]) {
    return process.env[envVar];
  }
  if (fs.existsSync(worktreeRelative)) {
    return worktreeRelative;
  }
  return opsFallback;
}

function buildIntegrateEnv(evidenceDir, worktreeDir) {
  const heavyScript = resolveScriptPath(
    'CAIRN_HEAVY_SCRIPT',
    path.join(worktreeDir, 'scripts', 'ops', 'landing', 'heavy.sh'),
    path.join(OPS_DIR, 'heavy.sh'),
  );
  const e2eScript = resolveScriptPath(
    'CAIRN_E2E_SCRIPT',
    path.join(worktreeDir, 'scripts', 'testing', 'e2e-affected.mjs'),
    path.join(OPS_DIR, '..', '..', 'testing', 'e2e-affected.mjs'),
  );
  const env = {
    ...process.env,
    CAIRN_INTEGRATE_WORKTREE: EXPLICIT_INT_WT || worktreeDir,
    CAIRN_EVIDENCE_DIR: evidenceDir,
    CAIRN_HEAVY_SCRIPT: heavyScript,
    CAIRN_E2E_SCRIPT: e2eScript,
  };

  for (const key of [
    'CAIRN_S175_GATES_SCRIPT',
    'CAIRN_GITHUB_CI_EVIDENCE_SCRIPT',
    'CAIRN_PREFLIGHT_SCRIPT',
    'CAIRN_PUSH_QUEUE_SCRIPT',
    'CAIRN_INTEGRATE_LOCAL_ONLY',
  ]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }

  return env;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const worktreeDir = args.worktree || process.cwd();
  outcomeWorktree = worktreeDir;
  recordShipStarted(worktreeDir);
  const baseBranch = args.base || BASE_BRANCH;
  const localOnly = process.env.CAIRN_INTEGRATE_LOCAL_ONLY === '1';

  const statusRes = runGit(worktreeDir, ['status', '--porcelain']);
  if (statusRes.out.length > 0) {
    fail(`Refusing to ship: working tree is dirty in ${worktreeDir}\n${statusRes.out}`);
  }

  const branchRes = runGit(worktreeDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.out;
  if (!branch || branch === 'HEAD') {
    fail('Refusing to ship: detached HEAD is not supported');
  }

  const slice = args.slice || branch.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const evidenceDir = resolveEvidenceDir(slice);
  const integrateScript = path.join(OPS_DIR, 'integrate-slice.mjs');

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const effectiveBaseRef = resolveBaseRef(worktreeDir, baseBranch, localOnly);
    ensureRebasedOntoBase(worktreeDir, effectiveBaseRef);
    let violations = taskCommitViolations(worktreeDir, effectiveBaseRef);
    if (violations.length > 0 && repairTaskCommits(worktreeDir, effectiveBaseRef, branch)) {
      process.stderr.write(
        `Repaired the author and subject of ${violations.length} task commit(s) from the task title and configured identity.\n`,
      );
      violations = taskCommitViolations(worktreeDir, effectiveBaseRef);
    }
    if (violations.length > 0) {
      fail(refusalMessage(violations));
    }

    const integrateBase =
      localOnly && effectiveBaseRef !== 'FETCH_HEAD' ? effectiveBaseRef : baseBranch;
    const integrateArgs = [
      integrateScript,
      args.githubCi ? '--github-ci' : '--run-checks',
      '--slice',
      slice,
      '--branch',
      branch,
      '--base',
      integrateBase,
      '--worktree',
      worktreeDir,
    ];
    if (args.repo) {
      integrateArgs.push('--repo', args.repo);
    }
    if (args.required) {
      integrateArgs.push('--required', args.required);
    }
    if (args.dryRun) {
      integrateArgs.push('--dry-run');
    }

    const integrateRes = spawnSync(process.execPath, integrateArgs, {
      cwd: worktreeDir,
      env: buildIntegrateEnv(evidenceDir, worktreeDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 20 * 1024 * 1024,
    });

    if (integrateRes.status === 0) {
      if (integrateRes.stdout) {
        process.stdout.write(integrateRes.stdout);
      }
      recordShipOutcome(worktreeDir, { exitCode: 0, output: integrateRes.stdout ?? '' });
      return;
    }

    const rawCombined = stripAnsi(`${integrateRes.stderr ?? ''}\n${integrateRes.stdout ?? ''}`);
    const combinedErr = formatFailureOutput({
      stdout: integrateRes.stdout ?? '',
      stderr: integrateRes.stderr ?? '',
    });
    const baseMoved =
      integrateRes.status === 2 || /BASE_MOVED|not an ancestor|non-fast-forward/i.test(rawCombined);

    if (baseMoved && attempt < MAX_ATTEMPTS) {
      process.stderr.write(
        `Base branch moved during ship attempt ${attempt}/${MAX_ATTEMPTS}; rebasing and retrying...\n`,
      );
      continue;
    }

    fail(
      `integrate-slice.mjs failed (code ${integrateRes.status ?? 1}): ${combinedErr}`,
      integrateRes.status ?? 1,
    );
  }
}

main();
