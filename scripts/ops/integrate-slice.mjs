#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'main';
const DEFAULT_INT_WT =
  process.env.CAIRN_INTEGRATE_WORKTREE ?? '/home/xmon/Code/AgentProjects/cairn';

function parseArgs(argv) {
  const args = {
    slice: '',
    branch: '',
    base: DEFAULT_BASE,
    worktree: '',
    evidenceDir: '',
    dryRun: false,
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

function fail(message, code = 1, extra = {}) {
  const payload = { integrated: false, error: message, ...extra };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exit(code);
}

function resolveEvidenceDir(slice, explicitDir) {
  if (explicitDir) {
    return explicitDir;
  }
  if (process.env.CAIRN_EVIDENCE_DIR) {
    return process.env.CAIRN_EVIDENCE_DIR;
  }
  const xdgStateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgStateHome, 'cairn', 'evidence', slice);
}

function loadGateEvidence(evidenceDir) {
  const candidates = ['gate-e2e.json', 'gate-review.json'];
  for (const filename of candidates) {
    const fullPath = path.join(evidenceDir, filename);
    if (fs.existsSync(fullPath)) {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const data = JSON.parse(raw);
      return { path: fullPath, filename, data };
    }
  }
  return null;
}

function getPatchIds(cwd, range) {
  const revList = runGit(cwd, ['rev-list', '--reverse', range], {
    allowFail: true,
  });
  if (!revList.ok || !revList.out) {
    return [];
  }
  const commits = revList.out.split('\n').filter(Boolean);
  const patchIds = [];

  for (const commit of commits) {
    const diff = runGit(cwd, ['show', '--format=', commit], { allowFail: true });
    if (!diff.ok) {
      return [];
    }
    const patch = spawnSync('git', ['patch-id', '--stable'], {
      cwd,
      input: diff.out,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (patch.status !== 0) {
      return [];
    }
    const id = (patch.stdout ?? '').trim().split(/\s+/)[0] ?? '';
    if (!id) {
      return [];
    }
    patchIds.push(id);
  }

  return patchIds;
}

function isCleanRebaseOf(cwd, headSha, testedSha, baseRef, recordedBaseSha) {
  if (headSha === testedSha) {
    return true;
  }

  const headBase = runGit(cwd, ['merge-base', baseRef, headSha], {
    allowFail: true,
  });
  if (!headBase.ok || !headBase.out) {
    return false;
  }

  let testedBaseSha = recordedBaseSha || '';
  if (!testedBaseSha) {
    const testedBase = runGit(cwd, ['merge-base', baseRef, testedSha], {
      allowFail: true,
    });
    if (!testedBase.ok || !testedBase.out) {
      return false;
    }
    testedBaseSha = testedBase.out;
  }

  const headPatches = getPatchIds(cwd, `${headBase.out}..${headSha}`);
  const testedPatches = getPatchIds(cwd, `${testedBaseSha}..${testedSha}`);

  if (headPatches.length === 0 || headPatches.length !== testedPatches.length) {
    return false;
  }

  return headPatches.every((patchId, idx) => patchId === testedPatches[idx]);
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
  });

  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    const isBaseMoved = /BASE_MOVED|not an ancestor|non-fast-forward|behind/i.test(detail);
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

  const branchWorktree = args.worktree || process.cwd() || DEFAULT_INT_WT;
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
  const gate = loadGateEvidence(evidenceDir);
  if (!gate) {
    fail(`Missing gate-e2e.json or gate-review.json in ${evidenceDir}`, 1, {
      code: 'MISSING_GATE',
    });
  }

  if (gate.data.verdict !== 'PASS') {
    fail(
      `Gate ${gate.filename} verdict is '${String(gate.data.verdict ?? '')}', expected 'PASS'`,
      1,
      { code: 'GATE_NOT_PASS' },
    );
  }

  const testedSha = String(gate.data.head ?? gate.data.sha ?? gate.data.tested_sha ?? '').trim();
  if (!testedSha) {
    fail(`Gate ${gate.filename} is missing tested commit SHA`, 1, {
      code: 'GATE_MISSING_SHA',
    });
  }

  const ancestorRef = useSingleTrunkMain
    ? resolveMainAncestorRef(branchWorktree, baseRef)
    : baseRef;

  const matchesTested =
    head.out === testedSha ||
    isCleanRebaseOf(
      branchWorktree,
      head.out,
      testedSha,
      ancestorRef,
      typeof gate.data.base === 'string' ? gate.data.base : '',
    );

  if (!matchesTested) {
    fail(
      `HEAD (${head.out}) does not match tested SHA (${testedSha}) and is not a clean rebase`,
      1,
      { code: 'HEAD_MISMATCH' },
    );
  }

  if (process.env.CAIRN_SKIP_S175_GATES !== '1') {
    const hasFeatureMap = fs.existsSync(
      path.join(branchWorktree, '.agents', 'skills', 'verify-cairn', 'feature-map.json'),
    );
    if (hasFeatureMap || process.env.CAIRN_FORCE_S175_GATES === '1') {
      const s175Script =
        process.env.CAIRN_S175_GATES_SCRIPT ||
        (fs.existsSync(path.join(branchWorktree, 'scripts', 'ops', 'run-s175-gates.mjs'))
          ? path.join(branchWorktree, 'scripts', 'ops', 'run-s175-gates.mjs')
          : path.join(OPS_DIR, 'run-s175-gates.mjs'));
      if (fs.existsSync(s175Script)) {
        const s175ReportPath = path.join(evidenceDir, 's175-gates.json');
        const s175Res = spawnSync(
          process.execPath,
          [
            s175Script,
            '--repo',
            branchWorktree,
            '--base',
            ancestorRef,
            '--report-out',
            s175ReportPath,
          ],
          {
            cwd: branchWorktree,
            env: { ...process.env, PREPUSH_BASE_SHA: ancestorRef },
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        if (s175Res.status !== 0) {
          const detail = `${s175Res.stderr ?? ''}\n${s175Res.stdout ?? ''}`.trim();
          fail(`s175 quality gates failed:\n${detail}`, 1, { code: 'S175_GATE_FAILED' });
        }
      }
    }
  }

  if (useSingleTrunkMain) {
    const ancestorCheck = runGit(
      branchWorktree,
      ['merge-base', '--is-ancestor', ancestorRef, head.out],
      { allowFail: true },
    );
    if (!ancestorCheck.ok) {
      fail(
        `${ancestorRef} is not an ancestor of ${head.out}; rebase onto ${ancestorRef} before landing`,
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
        }),
      );
      return;
    }

    const preflightScript =
      process.env.CAIRN_PREFLIGHT_SCRIPT || path.join(OPS_DIR, 'preflight.mjs');
    const pushQueueScript =
      process.env.CAIRN_PUSH_QUEUE_SCRIPT || path.join(OPS_DIR, 'push-queue.mjs');
    const reason = `slice ${args.slice}`;

    runOpsScript(preflightScript, ['--wait', '--reason', reason], branchWorktree);
    runOpsScript(pushQueueScript, ['--wait', '--reason', reason], branchWorktree);

    console.log(
      JSON.stringify({
        integrated: true,
        landed_on: 'main',
        head: head.out,
        reviewed: testedSha,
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
      }),
    );
    return;
  }

  landLocalFastForward({
    branchWorktree,
    intWt: DEFAULT_INT_WT,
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
    }),
  );
}

main();
