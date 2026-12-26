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
import {
  evaluateIssueClosingIntent,
  evaluateIssueReference,
  extractIssueLinks,
} from '../../gates/issue-ref-gate.mjs';
import { scanBranch } from '../security/secret-scan.mjs';
import {
  pruneCargoBuildDir,
  prunePreviewDir,
  reapStaleDevProcesses,
  reclaimMergedWorktrees,
} from './dev-disk-gc.mjs';

const POST_LAND_GC_LOG_THRESHOLD_BYTES = 10 * 1024 * 1024;
const BYTES_PER_MB = 1024 * 1024;

export const DEFAULT_POLL_SECONDS = 15;
const TRANSIENT_NET_ERROR_RE =
  /SSL_ERROR_SYSCALL|LibreSSL|Could not resolve host|Connection reset|unexpected EOF|": EOF|ETIMEDOUT|ECONNRESET|EAI_AGAIN|HTTP (?:403|429|500|502|503|504)|Failed to connect to github\.com|Transferred a partial file|expected flush after ref listing|cannot lock ref 'refs\/remotes\/[^']+': (?:is at [0-9a-f]+ but expected [0-9a-f]+|Unable to create '[^']+\.lock': File exists)/i;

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

const OWNER_TRAILER = /^(Amp-Thread-ID|Lane):[ \t]*(.+?)[ \t]*$/im;

export function unownedCommits(commits) {
  return commits.filter((commit) => !OWNER_TRAILER.test(commit.body)).map((commit) => commit.sha);
}

export function linearizeOntoUpstream({ upstream = 'origin/main', prefix = '[land]', cwd } = {}) {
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
  'not pushed: this branch contains merge commits that cannot be replayed onto origin/main without conflicts, and main stays linear. Run git rebase origin/main, resolve the files, git rebase --continue, then node scripts/ops/landing/land.mjs again.';

export function stampCommand(lane) {
  return `git log -1 --format=%B | grep -Eq '^(Amp-Thread-ID|Lane):' || git commit -q --amend --allow-empty --no-edit --trailer 'Lane: ${lane}'`;
}

export function stampUnownedCommits({
  lane,
  upstream = 'origin/main',
  prefix = '[land]',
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
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state url mergeable isInMergeQueue autoMergeRequest{enabledAt} mergeCommit{oid}}}}';

export const PR_FOOTER = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

export function landBranchRef(sha) {
  return `${LAND_REF_PREFIX}${sha}`;
}

export function parseLandArgs(argv = []) {
  const closes = [];
  const seen = new Set();
  let refsOnly = false;

  const addCloseId = (rawToken) => {
    const cleaned = rawToken.trim().replace(/^#/, '');
    if (!/^[1-9]\d*$/.test(cleaned)) {
      throw new Error(`invalid issue number for --closes: ${JSON.stringify(rawToken)}`);
    }
    const id = Number(cleaned);
    if (!seen.has(id)) {
      seen.add(id);
      closes.push(id);
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--refs-only') {
      refsOnly = true;
    } else if (arg === '--closes') {
      const next = argv[++i];
      if (!next) throw new Error('--closes requires an issue number (e.g. --closes 7053)');
      for (const part of next.split(',')) addCloseId(part);
    } else if (arg.startsWith('--closes=')) {
      const value = arg.slice('--closes='.length);
      if (!value) throw new Error('--closes requires an issue number (e.g. --closes 7053)');
      for (const part of value.split(',')) addCloseId(part);
    } else {
      throw new Error(`unknown argument: ${arg} (expected --closes <n> or --refs-only)`);
    }
  }

  return { closes, refsOnly };
}

export function pullRequestBody(message, options = {}) {
  const base = message.trim();
  const alreadyClosing = new Set(extractIssueLinks([base]).closes);
  const missingCloses = (options.closes ?? []).filter(
    (id) => Number.isInteger(id) && id > 0 && !alreadyClosing.has(id),
  );
  const closesLines = missingCloses.map((id) => `Closes #${id}`).join('\n');
  const content = closesLines ? `${base}\n\n${closesLines}` : base;
  return `${content}\n\n${PR_FOOTER}\n`;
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
    conflicts: pr.mergeable === 'CONFLICTING',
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
  const untilReachable = (request) => {
    for (;;) {
      try {
        return request();
      } catch (error) {
        if (!isTransientGitNetworkError(error) || now() > deadline) throw error;
        sleep(pollSeconds);
      }
    }
  };
  untilReachable(() =>
    ghText(['pr', 'merge', String(number), '--repo', repo, '--auto', '--squash']),
  );
  log(`[land] pull request #${number} is queued for main; waiting for the merge queue`);
  let idle = 0;
  for (;;) {
    const pr = untilReachable(() => readPullRequest({ repo, number, ghJson }));
    if (pr.state === 'MERGED') return { landed: true, number, branch, mainSha: pr.mergeCommit };
    if (pr.state === 'CLOSED')
      return { landed: false, number, branch, reason: 'closed', url: pr.url };
    if (pr.conflicts && !pr.inQueue)
      return { landed: false, number, branch, reason: 'conflict', url: pr.url };
    idle = pr.autoMerge || pr.inQueue ? 0 : idle + 1;
    if (idle >= 3) return { landed: false, number, branch, reason: 'left-queue', url: pr.url };
    if (now() > deadline) return { landed: false, number, branch, reason: 'timeout', url: pr.url };
    sleep(pollSeconds);
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const repo = process.env.CAIRN_REPO ?? 'xiechimon/cairn';
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const POLL_SECONDS = Number(process.env.LAND_POLL_SECONDS ?? DEFAULT_POLL_SECONDS);
  const waitMinutes = Number(process.env.LAND_WAIT_MINUTES ?? 240);
  const deadline = Date.now() + waitMinutes * 60_000;
  const ancestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status === 0;
  const ghJson = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }));
  const sleep = (seconds) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
  const runQuiet = (command, args) => spawnSync(command, args, { stdio: 'inherit' }).status;
  const fail = (message, code = 1) => {
    console.error(`[land] ${message}`);
    process.exit(code);
  };

  let cliArgs;
  try {
    cliArgs = parseLandArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
  }

  for (;;) {
    const fetched = spawnSync('git', ['fetch', '--quiet', 'origin', 'main'], { encoding: 'utf8' });
    if (fetched.status === 0) break;
    if (isTransientGitNetworkError({ stderr: fetched.stderr }) && Date.now() < deadline) {
      sleep(POLL_SECONDS);
      continue;
    }
    process.stderr.write(fetched.stderr ?? '');
    fail('could not fetch origin/main; nothing was pushed.');
  }
  if (!linearizeOntoUpstream({ prefix: '[land]' }).ok) fail(LINEARIZE_REFUSAL);
  const lane = localLane(git(['rev-parse', '--show-toplevel']));
  if (!stampUnownedCommits({ lane, prefix: '[land]' }).ok) {
    fail(
      'could not stamp the owner trailer (a dirty tree or a conflict); fix that and run it again. Nothing was pushed.',
    );
  }
  const empty = emptyCommitsAhead();
  if (empty.length > 0) {
    fail(
      `not pushed: ${empty.map((sha) => sha.slice(0, 9)).join(', ')} change no files. Drop each empty commit with git rebase --onto <sha>^ <sha>.`,
    );
  }
  if (ancestor('HEAD', 'origin/main')) {
    console.log(`[land] ${git(['rev-parse', '--short=9', 'HEAD'])} is already on main`);
    process.exit(0);
  }
  if (!ancestor('origin/main', 'HEAD')) {
    const rebased = spawnSync('git', ['rebase', 'origin/main'], { stdio: 'inherit' });
    if (rebased.status !== 0) {
      spawnSync('git', ['rebase', '--abort'], { stdio: 'inherit' });
      fail(
        'not pushed: this change conflicts with origin/main. Run git rebase origin/main, resolve the files, git rebase --continue, then node scripts/ops/landing/land.mjs again.',
      );
    }
    console.log(
      `[land] rebased onto origin/main (${git(['rev-parse', '--short=9', 'origin/main'])})`,
    );
  }
  const scanned = scanBranch(process.cwd());
  if (scanned.output) process.stdout.write(scanned.output);
  if (scanned.code !== 0) fail(`not pushed: ${scanned.message}`, scanned.code);
  const revert = spawnSync(process.execPath, [join(import.meta.dirname, 'revert-guard.mjs')], {
    stdio: 'inherit',
  });
  if (revert.status !== 0) fail('not pushed: revert-guard refused this head.', revert.status ?? 1);

  const head = git(['rev-parse', 'HEAD']);
  const messages = git(['log', '--reverse', '--format=%B%x1e', 'origin/main..HEAD'])
    .split('\x1e')
    .map((message) => message.trim())
    .filter(Boolean);
  const changedFiles = git(['diff', '--name-only', '-z', 'origin/main..HEAD'])
    .split('\0')
    .filter(Boolean);
  const prBody = pullRequestBody(messages.join('\n\n'), { closes: cliArgs.closes });
  const title = messages[0]?.split('\n')[0] ?? '';
  const issueCheck = evaluateIssueReference({
    changedFiles,
    commitMessages: messages,
    title,
    body: prBody,
  });
  if (!issueCheck.ok) {
    console.warn(`[land] warning: ${issueCheck.reason}`);
  }
  const closingCheck = evaluateIssueClosingIntent({
    changedFiles,
    commitMessages: messages,
    title,
    body: prBody,
    explicitCloses: cliArgs.closes,
    allowRefsOnly: cliArgs.refsOnly,
  });
  if (!closingCheck.ok) {
    fail(`not pushed: ${closingCheck.reason}`);
  }
  let outcome;
  try {
    outcome = landThroughMergeQueue({
      repo,
      sha: head,
      title: messages[0].split('\n')[0],
      body: prBody,
      git: (args) => execFileSync('git', args, { stdio: 'inherit' }),
      ghText: (args) => execFileSync('gh', args, { encoding: 'utf8' }),
      ghJson,
      sleep,
      pollSeconds: POLL_SECONDS,
      deadline,
    });
  } catch (error) {
    fail(`not landed: ${error.message}`, error.status ?? 1);
  }
  if (!outcome.landed) {
    const why = {
      closed: 'was closed without merging',
      conflict: 'conflicts with main; rebase the lane on origin/main, then run land again',
      'left-queue':
        'left the merge queue (a failed check or a conflict with main); read the pull request, fix it in the lane, then run land again',
      timeout: `is still waiting after ${waitMinutes} minutes; run land again to keep waiting`,
    }[outcome.reason];
    fail(
      `pull request #${outcome.number} ${why}: ${outcome.url}`,
      outcome.reason === 'timeout' ? 2 : 1,
    );
  }
  runQuiet('git', ['push', '--quiet', '--no-follow-tags', 'origin', '--delete', outcome.branch]);
  console.log(
    `[land] landed ${head.slice(0, 9)} on main as ${outcome.mainSha} (pull request #${outcome.number})`,
  );
  if (process.env.CAIRN_SKIP_POST_LAND_GC !== '1') {
    try {
      const gc = pruneCargoBuildDir(join(homedir(), '.cargo', 'cairn-nsh-build'), {
        dryRun: false,
      });
      if (gc.freedBytes >= POST_LAND_GC_LOG_THRESHOLD_BYTES) {
        console.log(
          `[land] pruned ${Math.round(gc.freedBytes / BYTES_PER_MB)} MB stale cargo build-dir caches`,
        );
      }
      const mainRepoRoot = join(homedir(), 'Code', 'cairn');
      const worktreesDir = join(homedir(), 'Code', 'cairn-worktrees');
      if (existsSync(mainRepoRoot) && existsSync(worktreesDir)) {
        const wtResult = reclaimMergedWorktrees({
          repoRoot: mainRepoRoot,
          worktreesDir,
          repo,
          skipPaths: [process.cwd()],
          dryRun: false,
        });
        if (wtResult.reclaimed.length > 0) {
          console.log(`[land] reclaimed ${wtResult.reclaimed.length} merged worktree(s)`);
        }
        const procResult = reapStaleDevProcesses({ dryRun: false });
        if (procResult.reapedCount > 0) {
          console.log(`[land] reaped ${procResult.reapedCount} stale dev process(es)`);
        }
      }
      const previewsDir = join(homedir(), '.cairn', 'previews');
      if (existsSync(previewsDir)) {
        const previewResult = prunePreviewDir(previewsDir, { dryRun: false });
        if (previewResult.removedCount > 0) {
          console.log(`[land] expired ${previewResult.removedCount} preview director(ies)`);
        }
      }
    } catch {}
  }
  process.exit(0);
}
