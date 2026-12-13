#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASE_BRANCH = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'main';
const INT_WT = process.env.CAIRN_INTEGRATE_WORKTREE ?? '/home/xmon/Code/AgentProjects/cairn';
const MAX_ATTEMPTS = Number.parseInt(process.env.CAIRN_SHIP_MAX_ATTEMPTS ?? '2', 10) || 2;

function parseArgs(argv) {
  const args = {
    slice: '',
    base: BASE_BRANCH,
    worktree: '',
    dryRun: false,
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
    } else if (!token.startsWith('--') && !args.slice) {
      args.slice = token;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function runGit(cwd, gitArgs, { allowFail = false } = {}) {
  const result = spawnSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.status !== 0 && !allowFail) {
    const stderr = (result.stderr ?? '').trim();
    throw new Error(`git ${gitArgs.join(' ')} failed (code ${result.status ?? 1}): ${stderr}`);
  }

  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    out: (result.stdout ?? '').trim(),
    err: (result.stderr ?? '').trim(),
  };
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function resolveEvidenceDir(slice) {
  if (process.env.CAIRN_EVIDENCE_DIR) {
    return process.env.CAIRN_EVIDENCE_DIR;
  }
  const xdgStateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgStateHome, 'cairn', 'evidence', slice);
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
  } else if (fs.existsSync(INT_WT)) {
    const wtCommon = resolveGitCommonDir(worktreeDir);
    const intCommon = resolveGitCommonDir(INT_WT);
    if (wtCommon && intCommon && wtCommon !== intCommon) {
      const fetched = runGit(worktreeDir, ['fetch', '--no-tags', INT_WT, shortBase], {
        allowFail: true,
      });
      if (fetched.ok) {
        return 'FETCH_HEAD';
      }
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
    fail(`Automatic rebase onto '${baseRef}' failed with conflicts:\n${rebase.err || rebase.out}`);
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

function runChangedAreaE2e({ worktreeDir, baseSha, slice, evidenceDir }) {
  const heavyScript = resolveScriptPath(
    'CAIRN_HEAVY_SCRIPT',
    path.join(worktreeDir, 'scripts', 'heavy.sh'),
    path.join(OPS_DIR, '..', 'heavy.sh'),
  );
  const e2eScript = resolveScriptPath(
    'CAIRN_E2E_SCRIPT',
    path.join(worktreeDir, 'scripts', 'ops', 'e2e-affected.mjs'),
    path.join(OPS_DIR, 'e2e-affected.mjs'),
  );

  const env = {
    ...process.env,
    PREPUSH_BASE_SHA: baseSha,
    CAIRN_SLICE: slice,
    CAIRN_EVIDENCE_DIR: evidenceDir,
  };

  let result;
  if (fs.existsSync(heavyScript)) {
    result = spawnSync('bash', [heavyScript, process.execPath, e2eScript], {
      cwd: worktreeDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    result = spawnSync(process.execPath, [e2eScript], {
      cwd: worktreeDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

function runS175Gates({ worktreeDir, baseSha, evidenceDir }) {
  if (process.env.CAIRN_SKIP_S175_GATES === '1') {
    return {
      ok: true,
      skipped: true,
      mutationScore: null,
      reportPath: null,
      stdout: '',
      stderr: '',
    };
  }
  const hasFeatureMap = fs.existsSync(
    path.join(worktreeDir, '.agents', 'skills', 'verify-cairn', 'feature-map.json'),
  );
  if (!hasFeatureMap && process.env.CAIRN_FORCE_S175_GATES !== '1') {
    return {
      ok: true,
      skipped: true,
      mutationScore: null,
      reportPath: null,
      stdout: '',
      stderr: '',
    };
  }
  const s175Script = resolveScriptPath(
    'CAIRN_S175_GATES_SCRIPT',
    path.join(worktreeDir, 'scripts', 'ops', 'run-s175-gates.mjs'),
    path.join(OPS_DIR, 'run-s175-gates.mjs'),
  );
  if (!fs.existsSync(s175Script)) {
    return {
      ok: true,
      skipped: true,
      mutationScore: null,
      reportPath: null,
      stdout: '',
      stderr: '',
    };
  }
  fs.mkdirSync(evidenceDir, { recursive: true });
  const reportPath = path.join(evidenceDir, 's175-gates.json');
  const result = spawnSync(
    process.execPath,
    [s175Script, '--repo', worktreeDir, '--base', baseSha, '--report-out', reportPath],
    {
      cwd: worktreeDir,
      env: { ...process.env, PREPUSH_BASE_SHA: baseSha },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let mutationScore = null;
  if (fs.existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      if (typeof parsed?.mutation_score === 'number') {
        mutationScore = parsed.mutation_score;
      } else if (typeof parsed?.gates?.mutation?.score === 'number') {
        mutationScore = parsed.gates.mutation.score;
      }
    } catch {
      mutationScore = null;
    }
  }
  return {
    ok: result.status === 0,
    skipped: false,
    status: result.status ?? 1,
    mutationScore,
    reportPath,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

function writeGateE2e({
  evidenceDir,
  slice,
  branch,
  baseSha,
  baseRef,
  headSha,
  verdict,
  mutationScore = null,
  s175ReportPath = null,
}) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const gatePath = path.join(evidenceDir, 'gate-e2e.json');
  const payload = {
    slice,
    branch,
    base: baseSha,
    base_ref: baseRef,
    head: headSha,
    verdict,
    ...(mutationScore !== null ? { mutation_score: mutationScore } : {}),
    ...(s175ReportPath ? { s175_gates_report: s175ReportPath } : {}),
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(gatePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return gatePath;
}

function buildIntegrateEnv(evidenceDir) {
  const env = {
    ...process.env,
    CAIRN_INTEGRATE_WORKTREE: INT_WT,
    CAIRN_EVIDENCE_DIR: evidenceDir,
  };

  if (process.env.CAIRN_PREFLIGHT_SCRIPT !== undefined) {
    env.CAIRN_PREFLIGHT_SCRIPT = process.env.CAIRN_PREFLIGHT_SCRIPT;
  }
  if (process.env.CAIRN_PUSH_QUEUE_SCRIPT !== undefined) {
    env.CAIRN_PUSH_QUEUE_SCRIPT = process.env.CAIRN_PUSH_QUEUE_SCRIPT;
  }
  if (process.env.CAIRN_INTEGRATE_LOCAL_ONLY !== undefined) {
    env.CAIRN_INTEGRATE_LOCAL_ONLY = process.env.CAIRN_INTEGRATE_LOCAL_ONLY;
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

    const headSha = runGit(worktreeDir, ['rev-parse', 'HEAD']).out;
    const baseSha = runGit(worktreeDir, ['merge-base', effectiveBaseRef, 'HEAD']).out;

    const e2eResult = runChangedAreaE2e({
      worktreeDir,
      baseSha,
      slice,
      evidenceDir,
    });

    if (!e2eResult.ok) {
      writeGateE2e({
        evidenceDir,
        slice,
        branch,
        baseSha,
        baseRef: effectiveBaseRef,
        headSha,
        verdict: 'FAIL',
      });
      fail(
        `Changed-area E2E failed (code ${e2eResult.status}):\n${e2eResult.stderr || e2eResult.stdout}`,
        e2eResult.status || 1,
      );
    }

    const s175Result = runS175Gates({
      worktreeDir,
      baseSha,
      evidenceDir,
    });

    if (!s175Result.ok) {
      writeGateE2e({
        evidenceDir,
        slice,
        branch,
        baseSha,
        baseRef: effectiveBaseRef,
        headSha,
        verdict: 'FAIL',
        mutationScore: s175Result.mutationScore,
        s175ReportPath: s175Result.reportPath,
      });
      fail(
        `s175 quality gates failed (code ${s175Result.status}):\n${s175Result.stderr || s175Result.stdout}`,
        s175Result.status || 1,
      );
    }

    writeGateE2e({
      evidenceDir,
      slice,
      branch,
      baseSha,
      baseRef: effectiveBaseRef,
      headSha,
      verdict: 'PASS',
      mutationScore: s175Result.mutationScore,
      s175ReportPath: s175Result.reportPath,
    });

    const integrateArgs = [
      integrateScript,
      '--slice',
      slice,
      '--branch',
      branch,
      '--base',
      baseBranch,
      '--worktree',
      worktreeDir,
    ];
    if (args.dryRun) {
      integrateArgs.push('--dry-run');
    }

    const integrateRes = spawnSync(process.execPath, integrateArgs, {
      cwd: worktreeDir,
      env: buildIntegrateEnv(evidenceDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (integrateRes.status === 0) {
      if (integrateRes.stdout) {
        process.stdout.write(integrateRes.stdout);
      }
      return;
    }

    const combinedErr = `${integrateRes.stderr ?? ''}\n${integrateRes.stdout ?? ''}`.trim();
    const baseMoved =
      integrateRes.status === 2 || /BASE_MOVED|not an ancestor|non-fast-forward/i.test(combinedErr);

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
