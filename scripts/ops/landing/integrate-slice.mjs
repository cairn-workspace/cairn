#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatFailureOutput, stripAnsi } from './ops-output.mjs';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'main';
const EXPLICIT_INT_WT = process.env.CAIRN_INTEGRATE_WORKTREE ?? '';
const DEFAULT_GITHUB_REPO = process.env.CAIRN_GITHUB_REPO ?? 'xiechimon/cairn';

function parseArgs(argv) {
  const args = {
    slice: '',
    branch: '',
    base: DEFAULT_BASE,
    worktree: '',
    evidenceDir: '',
    dryRun: false,
    runChecks: false,
    githubCi: false,
    repo: DEFAULT_GITHUB_REPO,
    required: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--slice') {
      args.slice = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--branch') {
      args.branch = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--base') {
      args.base = argv[i + 1] ?? DEFAULT_BASE;
      i += 1;
    } else if (token === '--worktree') {
      args.worktree = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--evidence-dir') {
      args.evidenceDir = argv[i + 1] ?? '';
      i += 1;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--run-checks') {
      args.runChecks = true;
    } else if (token === '--github-ci') {
      args.githubCi = true;
    } else if (token === '--repo') {
      args.repo = argv[i + 1] ?? DEFAULT_GITHUB_REPO;
      i += 1;
    } else if (token === '--required') {
      args.required = argv[i + 1] ?? '';
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

export function runGit(cwd, gitArgs, { allowFail = false } = {}) {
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

function fail(message, code = 1, extra = {}) {
  const payload = { integrated: false, error: message, ...extra };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exit(code);
}

export function resolveEvidenceDir(slice, explicitDir) {
  if (explicitDir) {
    return explicitDir;
  }
  if (process.env.CAIRN_EVIDENCE_DIR) {
    return process.env.CAIRN_EVIDENCE_DIR;
  }
  const xdgStateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgStateHome, 'cairn', 'evidence', slice);
}

function resolveScriptPath(envVar, candidates) {
  if (process.env[envVar]) {
    return process.env[envVar];
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1];
}

function sha256Digest(content) {
  return `sha256:${crypto.createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

function makeRunId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

function findPreexistingGateFiles(evidenceDir) {
  const found = [];
  for (const filename of ['gate-checks.json', 'gate-review.json']) {
    const fullPath = path.join(evidenceDir, filename);
    if (fs.existsSync(fullPath)) {
      found.push(fullPath);
    }
  }
  return found;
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
  const s175Script = resolveScriptPath('CAIRN_S175_GATES_SCRIPT', [
    path.join(worktreeDir, 'scripts', 'ops', 'quality', 'run-s175-gates.mjs'),
    path.join(OPS_DIR, '..', 'quality', 'run-s175-gates.mjs'),
  ]);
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
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function writeProducedEvidence({
  evidenceDir,
  slice,
  branch,
  baseSha,
  baseRef,
  headSha,
  verdict,
  producer,
  runId,
  logContent,
  mutationScore = null,
  s175ReportPath = null,
}) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const logPath = path.join(evidenceDir, 'gate-checks.log');
  fs.writeFileSync(logPath, logContent, 'utf8');
  const logDigest = sha256Digest(logContent);
  const gatePath = path.join(evidenceDir, 'gate-checks.json');
  const payload = {
    slice,
    branch,
    base: baseSha,
    base_ref: baseRef,
    head: headSha,
    verdict,
    producer,
    run_id: runId,
    log_digest: logDigest,
    log_path: logPath,
    ...(mutationScore !== null ? { mutation_score: mutationScore } : {}),
    ...(s175ReportPath ? { s175_gates_report: s175ReportPath } : {}),
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(gatePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { gatePath, logPath, logDigest, payload };
}

function runInternalGateChecks({
  branchWorktree,
  slice,
  branch,
  ancestorRef,
  headSha,
  evidenceDir,
}) {
  const baseRes = runGit(branchWorktree, ['merge-base', ancestorRef, headSha], { allowFail: true });
  const baseSha = baseRes.ok && baseRes.out ? baseRes.out : ancestorRef;
  const runId = makeRunId('gate');

  const s175Result = runS175Gates({
    worktreeDir: branchWorktree,
    baseSha,
    evidenceDir,
  });

  const combinedLog = [
    `[run_id=${runId}] [head=${headSha}] [base=${baseSha}]`,
    `[step=s175] [skipped=${s175Result.skipped}] [status=${s175Result.status ?? 0}]`,
    s175Result.stdout,
    s175Result.stderr,
    '',
  ].join('\n');

  if (!s175Result.ok) {
    writeProducedEvidence({
      evidenceDir,
      slice,
      branch,
      baseSha,
      baseRef: ancestorRef,
      headSha,
      verdict: 'FAIL',
      producer: 'integrate-slice',
      runId,
      logContent: combinedLog,
      mutationScore: s175Result.mutationScore,
      s175ReportPath: s175Result.reportPath,
    });
    fail(
      `s175 quality gates failed (code ${s175Result.status}):\n${formatFailureOutput({ stdout: s175Result.stdout, stderr: s175Result.stderr })}`,
      1,
      { code: 'S175_GATE_FAILED', run_id: runId },
    );
  }

  return writeProducedEvidence({
    evidenceDir,
    slice,
    branch,
    baseSha,
    baseRef: ancestorRef,
    headSha,
    verdict: 'PASS',
    producer: 'integrate-slice',
    runId,
    logContent: combinedLog,
    mutationScore: s175Result.mutationScore,
    s175ReportPath: s175Result.reportPath,
  });
}

function verifyGithubActionsGate({
  branchWorktree,
  slice,
  branch,
  ancestorRef,
  headSha,
  evidenceDir,
  repo,
  required,
}) {
  const ghScript = resolveScriptPath('CAIRN_GITHUB_CI_EVIDENCE_SCRIPT', [
    path.join(branchWorktree, 'scripts', 'ops', 'landing', 'github-ci-evidence.mjs'),
    path.join(OPS_DIR, 'github-ci-evidence.mjs'),
  ]);
  if (!fs.existsSync(ghScript)) {
    fail(`github-ci-evidence.mjs not found at ${ghScript}`, 1, { code: 'GITHUB_CI_UNAVAILABLE' });
  }

  fs.mkdirSync(evidenceDir, { recursive: true });
  const ghStateDir = path.join(evidenceDir, 'gh-ci-state');
  const scriptArgs = [ghScript, '--repo', repo, '--sha', headSha, '--state', ghStateDir];
  if (required) {
    scriptArgs.push('--required', required);
  }

  const res = spawnSync(process.execPath, scriptArgs, {
    cwd: branchWorktree,
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const runId = makeRunId('github-ci');
  const baseRes = runGit(branchWorktree, ['merge-base', ancestorRef, headSha], { allowFail: true });
  const baseSha = baseRes.ok && baseRes.out ? baseRes.out : ancestorRef;
  const cachePath = path.join(ghStateDir, 'github-evidence', `${headSha}.json`);
  const cachedRaw = fs.existsSync(cachePath) ? fs.readFileSync(cachePath, 'utf8') : '';
  const logContent = [
    `[run_id=${runId}] [repo=${repo}] [sha=${headSha}] [status=${res.status ?? 1}]`,
    res.stdout ?? '',
    res.stderr ?? '',
    cachedRaw,
    '',
  ].join('\n');

  if (res.status !== 0) {
    writeProducedEvidence({
      evidenceDir,
      slice,
      branch,
      baseSha,
      baseRef: ancestorRef,
      headSha,
      verdict: 'FAIL',
      producer: 'github-actions',
      runId,
      logContent,
    });
    const ciDetail = formatFailureOutput({
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    });
    fail(
      `GitHub Actions CI verification failed for ${headSha} (code ${res.status ?? 1}): ${ciDetail}`,
      1,
      { code: 'GITHUB_CI_NOT_GREEN', run_id: runId },
    );
  }

  return writeProducedEvidence({
    evidenceDir,
    slice,
    branch,
    baseSha,
    baseRef: ancestorRef,
    headSha,
    verdict: 'PASS',
    producer: 'github-actions',
    runId,
    logContent,
  });
}

function hasOriginRemote(cwd) {
  return runGit(cwd, ['remote', 'get-url', 'origin'], { allowFail: true }).ok;
}

function refExists(cwd, ref) {
  return runGit(cwd, ['rev-parse', '--verify', '--quiet', ref], {
    allowFail: true,
  }).ok;
}

function resolveMainAncestorRef(cwd, baseRef) {
  if (baseRef === 'origin/main') {
    if (refExists(cwd, 'refs/remotes/origin/main')) {
      return 'origin/main';
    }
    return 'main';
  }
  if (baseRef === 'main') {
    if (hasOriginRemote(cwd)) {
      runGit(cwd, ['fetch', '--no-tags', 'origin', 'main'], {
        allowFail: true,
      });
      if (refExists(cwd, 'refs/remotes/origin/main')) {
        return 'origin/main';
      }
    }
    return 'main';
  }
  return baseRef;
}

function runOpsScript(scriptPath, scriptArgs, cwd) {
  const result = spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
    cwd,
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const rawCombined = stripAnsi(`${result.stderr ?? ''}\n${result.stdout ?? ''}`);
    const detail = formatFailureOutput({
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    });
    const isBaseMoved = /BASE_MOVED|not an ancestor|non-fast-forward|behind/i.test(rawCombined);
    fail(
      `${path.basename(scriptPath)} failed (code ${result.status ?? 1}): ${detail}`,
      isBaseMoved ? 2 : 1,
      isBaseMoved ? { code: 'BASE_MOVED' } : {},
    );
  }
}

function landLocalFastForward({ branchWorktree, intWt, baseRef, branch, headSha }) {
  if (!fs.existsSync(intWt)) {
    fail(`Integration worktree does not exist: ${intWt}`);
  }

  const commonDirRes = runGit(intWt, ['rev-parse', '--git-common-dir']);
  const commonDir = path.resolve(intWt, commonDirRes.out);
  const lockFile = path.join(commonDir, 'cairn-integrate.lock');

  const shortBase = baseRef.replace(/^origin\//, '');
  const intBaseRes = runGit(intWt, ['rev-parse', '--verify', shortBase], {
    allowFail: true,
  });
  if (!intBaseRes.ok) {
    fail(`Base branch '${shortBase}' not found in ${intWt}`);
  }

  const hasCommit = runGit(intWt, ['cat-file', '-e', `${headSha}^{commit}`], {
    allowFail: true,
  });
  if (!hasCommit.ok) {
    const fetchRef = branch || 'HEAD';
    runGit(intWt, ['fetch', '--no-tags', branchWorktree, fetchRef]);
  }

  const ancestorCheck = runGit(intWt, ['merge-base', '--is-ancestor', intBaseRes.out, headSha], {
    allowFail: true,
  });
  if (!ancestorCheck.ok) {
    fail(
      `Base branch '${shortBase}' (${intBaseRes.out}) is not an ancestor of ${headSha}; rebase required`,
      2,
      { code: 'BASE_MOVED' },
    );
  }

  const lockCmd = [
    'set -eu',
    'int_wt="$1"',
    'base_branch="$2"',
    'target_sha="$3"',
    'current_branch="$(git -C "$int_wt" rev-parse --abbrev-ref HEAD)"',
    'if [ "$current_branch" != "$base_branch" ]; then',
    '  git -C "$int_wt" checkout "$base_branch"',
    'fi',
    'git -C "$int_wt" merge --ff-only "$target_sha"',
  ].join('\n');

  try {
    execFileSync(
      'flock',
      ['-w', '60', lockFile, 'sh', '-c', lockCmd, '_', intWt, shortBase, headSha],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err
        ? String(err.stderr ?? '').trim()
        : String(err);
    const isBaseMoved = /Not possible to fast-forward|not an ancestor/i.test(stderr);
    fail(
      `Local fast-forward merge failed: ${stderr}`,
      isBaseMoved ? 2 : 1,
      isBaseMoved ? { code: 'BASE_MOVED' } : {},
    );
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  if (!args.slice) {
    fail('Missing required --slice <name> argument');
  }

  const branchWorktree = args.worktree || process.cwd();
  const baseRef = args.base || DEFAULT_BASE;
  const isMainBase = baseRef === 'main' || baseRef === 'origin/main';
  const localOnly = process.env.CAIRN_INTEGRATE_LOCAL_ONLY === '1';
  const useSingleTrunkMain = isMainBase && !localOnly;

  const branchRes = args.branch
    ? { ok: true, out: args.branch }
    : runGit(branchWorktree, ['rev-parse', '--abbrev-ref', 'HEAD'], {
        allowFail: true,
      });
  if (!branchRes.ok || !branchRes.out || branchRes.out === 'HEAD') {
    fail('Could not determine slice branch name');
  }

  const head = runGit(branchWorktree, ['rev-parse', branchRes.out], {
    allowFail: true,
  });
  if (!head.ok || !head.out) {
    fail(`Could not resolve commit for branch '${branchRes.out}'`);
  }

  const evidenceDir = resolveEvidenceDir(args.slice, args.evidenceDir);

  if (!args.runChecks && !args.githubCi) {
    const preexisting = findPreexistingGateFiles(evidenceDir);
    if (preexisting.length > 0) {
      fail(
        `Refusing pre-written gate file(s) (${preexisting.join(', ')}): integrate-slice does not trust agent-written evidence. Pass --run-checks (or use ship-cairn-task.mjs) or --github-ci.`,
        1,
        { code: 'UNTRUSTED_GATE_EVIDENCE' },
      );
    }
    fail(
      `Missing unforgeable gate execution for ${args.slice}: pass --run-checks (or use ship-cairn-task.mjs) or --github-ci.`,
      1,
      { code: 'MISSING_GATE' },
    );
  }

  const initialAncestorRef = useSingleTrunkMain
    ? resolveMainAncestorRef(branchWorktree, baseRef)
    : baseRef;

  const produced = args.githubCi
    ? verifyGithubActionsGate({
        branchWorktree,
        slice: args.slice,
        branch: branchRes.out,
        ancestorRef: initialAncestorRef,
        headSha: head.out,
        evidenceDir,
        repo: args.repo,
        required: args.required,
      })
    : runInternalGateChecks({
        branchWorktree,
        slice: args.slice,
        branch: branchRes.out,
        ancestorRef: initialAncestorRef,
        headSha: head.out,
        evidenceDir,
      });

  const testedSha = head.out;
  const finalAncestorRef = useSingleTrunkMain
    ? resolveMainAncestorRef(branchWorktree, baseRef)
    : baseRef;

  if (useSingleTrunkMain) {
    const ancestorCheck = runGit(
      branchWorktree,
      ['merge-base', '--is-ancestor', finalAncestorRef, head.out],
      { allowFail: true },
    );
    if (!ancestorCheck.ok) {
      fail(
        `${finalAncestorRef} is not an ancestor of ${head.out}; rebase onto ${finalAncestorRef} before landing`,
        2,
        { code: 'BASE_MOVED' },
      );
    }

    if (args.dryRun) {
      console.log(
        JSON.stringify({
          integrated: false,
          dryRun: true,
          wouldLand: head.out,
          base: baseRef,
          reviewed: testedSha,
          run_id: produced.payload.run_id,
          log_digest: produced.logDigest,
          producer: produced.payload.producer,
        }),
      );
      return;
    }

    const landScript = process.env.CAIRN_LAND_SCRIPT || path.join(OPS_DIR, 'land.mjs');

    runOpsScript(landScript, [], branchWorktree);

    console.log(
      JSON.stringify({
        integrated: true,
        landed_on: 'main',
        head: head.out,
        reviewed: testedSha,
        run_id: produced.payload.run_id,
        log_digest: produced.logDigest,
        producer: produced.payload.producer,
      }),
    );
    return;
  }

  if (args.dryRun) {
    console.log(
      JSON.stringify({
        integrated: false,
        dryRun: true,
        wouldLand: head.out,
        base: baseRef,
        reviewed: testedSha,
        run_id: produced.payload.run_id,
        log_digest: produced.logDigest,
        producer: produced.payload.producer,
      }),
    );
    return;
  }

  landLocalFastForward({
    branchWorktree,
    intWt: EXPLICIT_INT_WT || branchWorktree,
    baseRef,
    branch: branchRes.out,
    headSha: head.out,
  });

  console.log(
    JSON.stringify({
      integrated: true,
      landed_on: baseRef,
      head: head.out,
      reviewed: testedSha,
      run_id: produced.payload.run_id,
      log_digest: produced.logDigest,
      producer: produced.payload.producer,
    }),
  );
}

if (process.argv[1] && import.meta.filename === fs.realpathSync(process.argv[1])) {
  main();
}
