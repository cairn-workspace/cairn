#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { scanBranch } from '../security/secret-scan.mjs';
import { isCleanRebaseOf, ownerOf, rebaseOwnerLane } from './rebase-equivalence.mjs';
import {
  OPS_LANDING_GATE,
  opsScriptsChanged,
  runWholeRepoGates,
  WHOLE_REPO_GATES,
} from './whole-repo-gates.mjs';

export const DEFAULT_POLL_SECONDS = 15;
const MAX_REASON_LENGTH = 120;

export function parsePreflightArgs(argv) {
  let wait = false;
  let stampOnly = false;
  let reason = null;
  const normalize = (value) => value.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--wait') {
      wait = true;
    } else if (arg === '--stamp-only') {
      stampOnly = true;
    } else if (arg === '--reason') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
      i += 1;
      reason = normalize(next);
      if (!reason) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
    } else if (arg.startsWith('--reason=')) {
      reason = normalize(arg.slice('--reason='.length));
      if (!reason) {
        return {
          ok: false,
          error: '[preflight] --reason requires a non-empty explanation',
        };
      }
    } else {
      return {
        ok: false,
        error: `[preflight] unknown argument: ${arg}`,
      };
    }
  }
  return { ok: true, wait, stampOnly, reason };
}

const TRANSIENT_NET_ERROR_RE =
  /SSL_ERROR_SYSCALL|LibreSSL|Could not resolve host|Connection reset|unexpected EOF|ETIMEDOUT|ECONNRESET|EAI_AGAIN|HTTP (?:403|429|500|502|503|504)|Failed to connect to github\.com|Transferred a partial file|expected flush after ref listing|cannot lock ref 'refs\/remotes\/[^']+': (?:is at [0-9a-f]+ but expected [0-9a-f]+|Unable to create '[^']+\.lock': File exists)/i;

export function isTransientGitNetworkError(error) {
  const message = `${error?.stderr ?? ''}\n${error?.message ?? error ?? ''}`;
  return TRANSIENT_NET_ERROR_RE.test(message);
}

export function laneName(machine, worktree) {
  return `${machine}/${worktree}`.replace(/[^A-Za-z0-9._/-]/g, '-');
}

export function machineLaneId(home = homedir()) {
  const path = join(home, '.config', 'cairn-dev', 'lane-machine-id');
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const draft = `${path}.${process.pid}`;
    writeFileSync(draft, `m-${randomBytes(4).toString('hex')}\n`);
    try {
      linkSync(draft, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      rmSync(draft, { force: true });
    }
  }
  const id = readFileSync(path, 'utf8').trim();
  if (!/^m-[0-9a-f]{8}$/.test(id)) {
    throw new Error(`${path} does not hold a lane machine id; delete it and run again`);
  }
  return id;
}

export function localLane(worktreeRoot, home) {
  let canonical = resolve(worktreeRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {}
  const pathHash = createHash('sha256').update(canonical).digest('hex').slice(0, 6);
  return laneName(machineLaneId(home), `${basename(canonical)}-${pathHash}`);
}

export const GREEN_CONTEXTS = ['check'];

export function missingGreenContexts(checkRuns) {
  const green = new Set(
    checkRuns.filter((run) => run.conclusion === 'success').map((run) => run.name),
  );
  return GREEN_CONTEXTS.filter((name) => !green.has(name));
}

export function fetchCheckRuns({ repo, sha, gh }) {
  try {
    return gh([
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    ]).flatMap((page) => page?.check_runs ?? []);
  } catch (error) {
    if (/No commit found|HTTP (404|422)/.test(error.message)) return null;
    throw error;
  }
}

export function resolveRebaseOnlyEvidence({
  pushedSha,
  candidateShas,
  isCleanRebase,
  checkRunsOf,
}) {
  for (const sha of candidateShas) {
    if (!sha || sha === pushedSha) continue;
    if (!isCleanRebase(sha, pushedSha)) continue;
    const runs = checkRunsOf(sha) ?? [];
    if (missingGreenContexts(runs).length === 0) {
      return { ok: true, sha, mode: 'rebase-only' };
    }
  }
  return { ok: false };
}

export const RED_CONCLUSIONS = ['failure', 'timed_out', 'cancelled'];

export function failedGreenContexts(checkRuns) {
  const byName = new Map(checkRuns.map((run) => [run.name, run.conclusion]));
  return GREEN_CONTEXTS.filter((name) => RED_CONCLUSIONS.includes(byName.get(name) ?? ''));
}

export function unownedCommits(commits) {
  return commits.filter((commit) => ownerOf(commit.body) === null).map((commit) => commit.sha);
}

export function linearizeOntoUpstream({
  upstream = 'origin/main',
  prefix = '[push-queue]',
  cwd,
} = {}) {
  const execOpts = cwd ? { encoding: 'utf8', cwd } : { encoding: 'utf8' };
  const spawnOpts = cwd ? { stdio: 'inherit', cwd } : { stdio: 'inherit' };
  const git = (args) => execFileSync('git', args, execOpts).trim();
  const mergeCount = Number(git(['rev-list', '--merges', '--count', `${upstream}..HEAD`]));
  if (mergeCount === 0) return { ok: true, rebased: false, sha: git(['rev-parse', 'HEAD']) };
  console.log(
    `${prefix} ${mergeCount} merge commit(s) between ${upstream} and HEAD; rebasing so main stays linear`,
  );
  const rebase = spawnSync('git', ['rebase', upstream], spawnOpts);
  if (rebase.status !== 0) {
    spawnSync('git', ['rebase', '--abort'], spawnOpts);
    return { ok: false, rebased: false, sha: git(['rev-parse', 'HEAD']) };
  }
  return { ok: true, rebased: true, sha: git(['rev-parse', 'HEAD']) };
}

export const LINEARIZE_REFUSAL =
  'not pushed: this branch contains merge commits that cannot be replayed onto origin/main without conflicts, and main stays linear. Run git rebase origin/main, resolve the files, git rebase --continue, then node scripts/ops/landing/preflight.mjs --wait and node scripts/ops/landing/push-queue.mjs again.';

export function stampCommand(lane) {
  return `git log -1 --format=%B | grep -Eq '^(Amp-Thread-ID|Lane):' || git commit -q --amend --allow-empty --no-edit --trailer 'Lane: ${lane}'`;
}

export function stampUnownedCommits({
  lane,
  upstream = 'origin/main',
  prefix = '[push-queue]',
  cwd,
} = {}) {
  const execOpts = cwd ? { encoding: 'utf8', cwd } : { encoding: 'utf8' };
  const spawnOpts = cwd ? { stdio: 'inherit', cwd } : { stdio: 'inherit' };
  const git = (args) => execFileSync('git', args, execOpts).trim();
  const commits = git(['log', '--reverse', '--format=%H%x1f%B%x1e', `${upstream}..HEAD`])
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, body] = entry.split('\x1f');
      return { sha, body };
    });
  if (unownedCommits(commits).length === 0) {
    return { ok: true, stamped: false, sha: git(['rev-parse', 'HEAD']) };
  }
  console.log(`${prefix} stamping the commits that have no owner trailer with Lane: ${lane}`);
  const stamp = spawnSync('git', ['rebase', '--exec', stampCommand(lane), upstream], spawnOpts);
  if (stamp.status !== 0) {
    spawnSync('git', ['rebase', '--abort'], spawnOpts);
    return { ok: false, stamped: false, sha: git(['rev-parse', 'HEAD']) };
  }
  return { ok: true, stamped: true, sha: git(['rev-parse', 'HEAD']) };
}

export const LAND_REF_PREFIX = 'refs/heads/land/';

export function preflightRef(lane) {
  return `refs/heads/preflight/${lane}`;
}

export function pendingGreenContexts(checkRuns) {
  return checkRuns.some((run) => GREEN_CONTEXTS.includes(run.name) && !run.conclusion);
}

export function reuseStatusArgs(repo, sha, context, testedSha) {
  return [
    'api',
    '--method',
    'POST',
    `repos/${repo}/statuses/${sha}`,
    '-f',
    'state=success',
    '-f',
    `context=${context}`,
    '-f',
    `description=clean rebase of green ${testedSha.slice(0, 9)} with the same patches`,
    '-f',
    `target_url=https://github.com/${repo}/commit/${testedSha}/checks`,
  ];
}

export function markReusedGreen({ repo, sha, testedSha, run }) {
  return GREEN_CONTEXTS.every(
    (context) => run('gh', reuseStatusArgs(repo, sha, context, testedSha)) === 0,
  );
}

export function emptyCommitsFromLog(logOutput) {
  return logOutput
    .split('\0')
    .map((block) => block.trim().split('\n').filter(Boolean))
    .filter((lines) => lines.length === 1)
    .map(([sha]) => sha);
}

export function emptyCommitsAhead({
  cwd = process.cwd(),
  base = 'origin/main',
  head = 'HEAD',
} = {}) {
  const log = execFileSync(
    'git',
    ['log', '--no-merges', '--name-only', '--format=%x00%H', `${base}..${head}`],
    { cwd, encoding: 'utf8' },
  );
  return emptyCommitsFromLog(log);
}

const PULL_REQUEST_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state url isInMergeQueue autoMergeRequest{enabledAt} mergeCommit{oid}}}}';

export const PR_FOOTER = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

export function landBranchRef(sha) {
  return `${LAND_REF_PREFIX}${sha}`;
}

export function pullRequestBody(message) {
  return `${message.trim()}\n\n${PR_FOOTER}\n`;
}

export function pullRequestNumber(createOutput) {
  const match = /\/pull\/(\d+)\s*$/m.exec(createOutput);
  return match ? Number(match[1]) : null;
}

export function readPullRequest({ repo, number, ghJson }) {
  const [owner, name] = repo.split('/');
  const pr = ghJson([
    'api',
    'graphql',
    '-f',
    `query=${PULL_REQUEST_QUERY}`,
    '-F',
    `owner=${owner}`,
    '-F',
    `name=${name}`,
    '-F',
    `number=${number}`,
  ])?.data?.repository?.pullRequest;
  if (!pr) throw new Error(`pull request #${number} is not readable`);
  return {
    state: pr.state,
    url: pr.url,
    inQueue: pr.isInMergeQueue === true,
    autoMerge: pr.autoMergeRequest != null,
    mergeCommit: pr.mergeCommit?.oid ?? null,
  };
}

export function landThroughMergeQueue({
  repo,
  sha,
  title,
  body,
  git,
  ghText,
  ghJson,
  sleep,
  pollSeconds,
  deadline,
  now = Date.now,
  log = console.log,
}) {
  const branch = landBranchRef(sha).replace('refs/heads/', '');
  git(['push', '--quiet', '--no-follow-tags', 'origin', `${sha}:refs/heads/${branch}`]);
  const open = ghJson([
    'pr',
    'list',
    '--repo',
    repo,
    '--head',
    branch,
    '--state',
    'open',
    '--json',
    'number',
  ]);
  let number = open[0]?.number ?? null;
  if (number === null) {
    number = pullRequestNumber(
      ghText([
        'pr',
        'create',
        '--repo',
        repo,
        '--base',
        'main',
        '--head',
        branch,
        '--title',
        title,
        '--body',
        body,
      ]),
    );
    if (number === null) throw new Error('gh pr create did not print the pull request URL');
  }
  ghText(['pr', 'merge', String(number), '--repo', repo, '--auto', '--squash']);
  log(`[push-queue] pull request #${number} is queued for main; waiting for the merge queue`);
  let idle = 0;
  for (;;) {
    const pr = readPullRequest({ repo, number, ghJson });
    if (pr.state === 'MERGED') return { landed: true, number, branch, mainSha: pr.mergeCommit };
    if (pr.state === 'CLOSED')
      return { landed: false, number, branch, reason: 'closed', url: pr.url };
    idle = pr.autoMerge || pr.inQueue ? 0 : idle + 1;
    if (idle >= 3) return { landed: false, number, branch, reason: 'left-queue', url: pr.url };
    if (now() > deadline) return { landed: false, number, branch, reason: 'timeout', url: pr.url };
    sleep(pollSeconds);
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const parsed = parsePreflightArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error.replace('[preflight]', '[push-queue]'));
    process.exit(1);
  }
  const repo = process.env.CAIRN_REPO ?? 'xiechimon/cairn';
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const { wait, reason } = parsed;
  const POLL_SECONDS = Number(process.env.PUSH_QUEUE_POLL_SECONDS ?? DEFAULT_POLL_SECONDS);
  const waitMinutes = Number(process.env.PUSH_QUEUE_WAIT_MINUTES ?? 120);
  const deadline = Date.now() + waitMinutes * 60_000;
  const ancestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status === 0;
  const ghJson = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }));
  const checkRunsOf = (sha) => fetchCheckRuns({ repo, sha, gh: ghJson });
  const sleep = (seconds) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
  const runQuiet = (command, args) => spawnSync(command, args, { stdio: 'inherit' }).status;
  const fetchMain = () => {
    for (;;) {
      const fetch = spawnSync('git', ['fetch', '--quiet', 'origin', 'main'], { encoding: 'utf8' });
      if (fetch.status === 0) return;
      if (!isTransientGitNetworkError({ stderr: fetch.stderr }) || Date.now() > deadline) {
        process.stderr.write(fetch.stderr ?? '');
        console.error('[push-queue] could not fetch origin/main; nothing was pushed.');
        process.exit(1);
      }
      sleep(POLL_SECONDS);
    }
  };
  const testedShas = new Set();
  const resolveRebaseCandidate = (headSha) => {
    const candidates = new Set(testedShas);
    const ownerLane = rebaseOwnerLane(git(['log', '-1', '--format=%B', headSha]));
    if (ownerLane) {
      spawnSync(
        'git',
        [
          'fetch',
          '--quiet',
          'origin',
          `+refs/heads/preflight/${ownerLane}:refs/remotes/origin/preflight/${ownerLane}`,
        ],
        { stdio: 'ignore' },
      );
      const remoteRef = spawnSync(
        'git',
        ['rev-parse', '--verify', `refs/remotes/origin/preflight/${ownerLane}`],
        { encoding: 'utf8' },
      );
      if (remoteRef.status === 0 && remoteRef.stdout.trim()) {
        candidates.add(remoteRef.stdout.trim());
      }
      try {
        const listed = ghJson([
          'api',
          `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(`preflight/${ownerLane}`)}&status=success&per_page=10`,
        ]);
        for (const run of listed?.workflow_runs ?? []) {
          if (!run?.head_sha) continue;
          if (spawnSync('git', ['cat-file', '-e', `${run.head_sha}^{commit}`]).status !== 0) {
            spawnSync('git', ['fetch', '--quiet', 'origin', run.head_sha], { stdio: 'ignore' });
          }
          candidates.add(run.head_sha);
        }
      } catch {}
    }
    return resolveRebaseOnlyEvidence({
      pushedSha: headSha,
      candidateShas: [...candidates],
      isCleanRebase: (testedSha, targetSha) =>
        isCleanRebaseOf({
          cwd: process.cwd(),
          baseRef: 'origin/main',
          testedSha,
          headSha: targetSha,
        }),
      checkRunsOf: (sha) => {
        try {
          return checkRunsOf(sha);
        } catch {
          return null;
        }
      },
    });
  };

  const lane = localLane(git(['rev-parse', '--show-toplevel']));
  for (;;) {
    if (Date.now() > deadline) {
      console.error(
        `[push-queue] still waiting for preflight evidence after ${waitMinutes} minutes; rerun to keep waiting.`,
      );
      process.exit(2);
    }
    fetchMain();
    if (!linearizeOntoUpstream({ prefix: '[push-queue]' }).ok) {
      console.error(`[push-queue] ${LINEARIZE_REFUSAL}`);
      process.exit(1);
    }
    const stamped = stampUnownedCommits({ lane, prefix: '[push-queue]' });
    if (!stamped.ok) {
      console.error(
        '[push-queue] could not stamp the owner trailer (a dirty tree or a conflict); fix that and run it again. Nothing was pushed.',
      );
      process.exit(1);
    }
    const empty = emptyCommitsAhead();
    if (empty.length > 0) {
      console.error(
        `[push-queue] not pushed: ${empty.map((sha) => sha.slice(0, 9)).join(', ')} change no files. To rerun a flaky preflight, run node scripts/ops/landing/preflight.mjs --wait again on the same head; it reruns the failed jobs. Drop each empty commit with git rebase --onto <sha>^ <sha>.`,
      );
      process.exit(1);
    }
    if (ancestor('HEAD', 'origin/main')) {
      console.log(`[push-queue] ${git(['rev-parse', '--short=9', 'HEAD'])} is already on main`);
      process.exit(0);
    }
    if (!ancestor('origin/main', 'HEAD')) {
      testedShas.add(git(['rev-parse', 'HEAD']));
      const baseBeforeRebase = git(['merge-base', 'HEAD', 'origin/main']);
      const rebased = spawnSync('git', ['rebase', 'origin/main'], { stdio: 'inherit' });
      if (rebased.status !== 0) {
        spawnSync('git', ['rebase', '--abort'], { stdio: 'inherit' });
        console.error(
          '[push-queue] not pushed: this change conflicts with origin/main. Run git rebase origin/main, resolve the files, git rebase --continue, then node scripts/ops/landing/preflight.mjs --wait and node scripts/ops/landing/push-queue.mjs again.',
        );
        process.exit(1);
      }
      console.log(
        `[push-queue] rebased onto origin/main (${git(['rev-parse', '--short=9', 'origin/main'])})`,
      );
      const rebasedQueue = join(
        git(['rev-parse', '--show-toplevel']),
        'scripts/ops/landing/push-queue.mjs',
      );
      const reexecs = Number(process.env.PUSH_QUEUE_REEXEC ?? 0);
      if (
        reexecs < 3 &&
        existsSync(rebasedQueue) &&
        opsScriptsChanged({ cwd: process.cwd(), from: baseBeforeRebase, to: 'origin/main' })
          .length > 0
      ) {
        console.log(
          '[push-queue] scripts/ops changed on main; continuing with the rebased push-queue',
        );
        const next = spawnSync(process.execPath, [rebasedQueue, ...process.argv.slice(2)], {
          stdio: 'inherit',
          env: { ...process.env, PUSH_QUEUE_REEXEC: String(reexecs + 1) },
        });
        process.exit(next.status ?? 1);
      }
    }
    const head = git(['rev-parse', 'HEAD']);
    let runs;
    try {
      runs = checkRunsOf(head) ?? [];
    } catch (error) {
      console.error(
        `[push-queue] not pushed: the check-runs lookup failed (${error.message}); retry when the GitHub API answers.`,
      );
      process.exit(1);
    }
    const failed = failedGreenContexts(runs);
    if (failed.length > 0) {
      console.error(
        `[push-queue] not pushed: the preflight run for ${head.slice(0, 9)} went red in ${failed.join(', ')}. Fix the failures and run preflight again.`,
      );
      process.exit(1);
    }
    const exact = missingGreenContexts(runs).length === 0;
    const reuse = exact ? { ok: false } : resolveRebaseCandidate(head);
    if (!exact && !reuse.ok) {
      if (!wait) {
        console.error(
          `[push-queue] not pushed: ${head.slice(0, 9)} has no green ci evidence for ${GREEN_CONTEXTS.join(' + ')}.\n` +
            'Run node scripts/ops/landing/preflight.mjs --wait, or node scripts/ops/landing/push-queue.mjs --wait, which runs it for you.',
        );
        process.exit(1);
      }
      if (pendingGreenContexts(runs)) {
        sleep(POLL_SECONDS);
        continue;
      }
      const preflightArgs = [join(import.meta.dirname, 'preflight.mjs'), '--wait'];
      if (reason) preflightArgs.push('--reason', reason);
      const preflight = spawnSync(process.execPath, preflightArgs, { stdio: 'inherit' });
      if (preflight.status !== 0) process.exit(preflight.status ?? 1);
      continue;
    }
    if (reuse.ok) {
      console.log(
        `[push-queue] ${head.slice(0, 9)} is a clean rebase of the green ${reuse.sha.slice(0, 9)} with the same patches; marking it green by reuse`,
      );
      const scanned = scanBranch(process.cwd());
      if (scanned.output) process.stdout.write(scanned.output);
      if (scanned.code !== 0) {
        console.error(`[push-queue] not pushed: ${scanned.message}`);
        process.exit(scanned.code);
      }
      const opsMoved = opsScriptsChanged({
        cwd: process.cwd(),
        from: git(['merge-base', reuse.sha, 'origin/main']),
        to: 'origin/main',
      });
      const skew = runWholeRepoGates({
        cwd: process.cwd(),
        gates: opsMoved.length > 0 ? [...WHOLE_REPO_GATES, OPS_LANDING_GATE] : WHOLE_REPO_GATES,
      });
      if (!skew.ok) {
        console.error(skew.output);
        console.error(
          `[push-queue] not pushed: ${skew.gate} is red on ${head.slice(0, 9)} rebased onto origin/main, although each side passed alone. Fix it in the lane and run node scripts/ops/landing/preflight.mjs --wait again.`,
        );
        process.exit(1);
      }
      if (
        runQuiet('git', [
          'push',
          '--quiet',
          '--no-follow-tags',
          'origin',
          `${head}:${landBranchRef(head)}`,
        ]) !== 0 ||
        !markReusedGreen({ repo, sha: head, testedSha: reuse.sha, run: runQuiet })
      ) {
        console.error(
          `[push-queue] not pushed: could not record the reused verdict on ${head.slice(0, 9)}; run it again.`,
        );
        process.exit(1);
      }
    }
    const messages = git(['log', '--reverse', '--format=%B%x1e', 'origin/main..HEAD'])
      .split('\x1e')
      .map((message) => message.trim())
      .filter(Boolean);
    let outcome;
    try {
      outcome = landThroughMergeQueue({
        repo,
        sha: head,
        title: messages[0].split('\n')[0],
        body: pullRequestBody(messages.join('\n\n')),
        git: (args) => execFileSync('git', args, { stdio: 'inherit' }),
        ghText: (args) => execFileSync('gh', args, { encoding: 'utf8' }),
        ghJson,
        sleep,
        pollSeconds: POLL_SECONDS,
        deadline,
      });
    } catch (error) {
      console.error(`[push-queue] not landed: ${error.message}`);
      process.exit(error.status ?? 1);
    }
    if (!outcome.landed) {
      const why = {
        closed: 'was closed without merging',
        'left-queue':
          'left the merge queue (a failed check or a conflict with main); read the pull request, fix it in the lane, run preflight again, then push-queue again',
        timeout: `is still waiting after ${waitMinutes} minutes; run push-queue again to keep waiting`,
      }[outcome.reason];
      console.error(`[push-queue] pull request #${outcome.number} ${why}: ${outcome.url}`);
      process.exit(outcome.reason === 'timeout' ? 2 : 1);
    }
    runQuiet('git', ['push', '--quiet', '--no-follow-tags', 'origin', '--delete', outcome.branch]);
    console.log(
      `[push-queue] landed ${head.slice(0, 9)} on main as ${outcome.mainSha} (pull request #${outcome.number})`,
    );
    runQuiet('git', [
      'push',
      '--quiet',
      '--no-follow-tags',
      'origin',
      '--delete',
      preflightRef(lane),
    ]);
    process.exit(0);
  }
}
