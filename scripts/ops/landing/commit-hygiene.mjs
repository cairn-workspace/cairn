import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pushViolation } from '../../../packages/shared/src/tools/commit-identity.ts';
import {
  commitSubjectViolation,
  taskCommitSubject,
} from '../../../packages/shared/src/tools/commit-subject.ts';
import { runGit } from './integrate-slice.mjs';

const POLICY = JSON.parse(
  readFileSync(new URL('../../../packages/shared/commit-identity.json', import.meta.url), 'utf8'),
);

const REWRITE_HINT =
  'Cairn repairs these commits itself when the task title (CAIRN_TASK_TITLE) and the configured identity (GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL) are in the environment, and the branch is linear. ' +
  'Here it could not: reword the commit and reset its author to the configured GitHub identity, then ship again.';

const FIELDS = ['%H', '%T', '%P', '%an', '%ae', '%aI', '%cn', '%ce', '%cI'];

function listCommits(cwd, baseRef) {
  const log = runGit(cwd, [
    'log',
    '--reverse',
    `--format=${FIELDS.join('%x1f')}%x1e`,
    `${baseRef}..HEAD`,
  ]).out;
  return log
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [sha, tree, parents, an, ae, ad, cn, ce, cd] = entry.split('\x1f');
      const message = runGit(cwd, ['show', '-s', '--format=%B', sha]).out;
      return {
        sha,
        tree,
        parents: parents.split(' ').filter(Boolean),
        author: { name: an, email: ae },
        authorDate: ad,
        committer: { name: cn, email: ce },
        committerDate: cd,
        message,
      };
    });
}

function authorReason(commit) {
  return pushViolation(POLICY, [
    {
      sha: commit.sha.slice(0, 9),
      author: commit.author,
      committer: commit.committer,
      parents: 1,
    },
  ]);
}

function subjectReason(commit) {
  const reason = commitSubjectViolation(commit.message.split('\n')[0] ?? '');
  return reason === null ? null : `${commit.sha.slice(0, 9)} ${reason}`;
}

export function taskCommitViolations(cwd, baseRef) {
  return listCommits(cwd, baseRef)
    .filter((commit) => commit.parents.length < 2)
    .flatMap((commit) => [authorReason(commit), subjectReason(commit)])
    .filter((reason) => reason !== null);
}

function commitTree(cwd, commit, parent, identity, subject) {
  const lines = commit.message.split('\n');
  const message = [subject ?? lines[0], ...lines.slice(1)].join('\n');
  const author = identity ?? commit.author;
  const result = spawnSync('git', ['commit-tree', commit.tree, '-p', parent, '-F', '-'], {
    cwd,
    input: message,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_AUTHOR_DATE: commit.authorDate,
      GIT_COMMITTER_NAME: commit.committer.name,
      GIT_COMMITTER_EMAIL: commit.committer.email,
      GIT_COMMITTER_DATE: commit.committerDate,
    },
  });
  if (result.status !== 0) throw new Error(`git commit-tree failed: ${result.stderr}`);
  return result.stdout.trim();
}

export function repairTaskCommits(cwd, baseRef, branch, env = process.env) {
  const commits = listCommits(cwd, baseRef);
  if (commits.some((commit) => commit.parents.length !== 1)) return false;
  const identity =
    env.GIT_AUTHOR_NAME && env.GIT_AUTHOR_EMAIL
      ? { name: env.GIT_AUTHOR_NAME, email: env.GIT_AUTHOR_EMAIL }
      : null;
  const subject = env.CAIRN_TASK_TITLE
    ? taskCommitSubject({ title: env.CAIRN_TASK_TITLE, prompt: '', sessionId: branch })
    : null;
  const repairs = commits.map((commit) => ({
    commit,
    identity: authorReason(commit) === null ? null : identity,
    subject: subjectReason(commit) === null ? null : subject,
  }));
  const stillBad = repairs.some(
    ({ commit, identity: fix, subject: reword }) =>
      (authorReason(commit) !== null &&
        (fix === null ||
          pushViolation(POLICY, [
            { sha: 'repair', author: fix, committer: commit.committer, parents: 1 },
          ]) !== null)) ||
      (subjectReason(commit) !== null &&
        (reword === null || commitSubjectViolation(reword) !== null)),
  );
  if (
    stillBad ||
    repairs.every(({ identity: fix, subject: reword }) => fix === null && reword === null)
  )
    return false;
  let parent = commits[0].parents[0];
  for (const { commit, identity: fix, subject: reword } of repairs) {
    parent = commitTree(cwd, commit, parent, fix, reword);
  }
  const oldTip = commits.at(-1).sha;
  const updated = runGit(cwd, ['update-ref', `refs/heads/${branch}`, parent, oldTip], {
    allowFail: true,
  });
  return updated.ok;
}

export function refusalMessage(violations) {
  return `Refusing to ship: the task's commits would land with an identity or subject that does not describe the change:\n${violations.map((line) => `  - ${line}`).join('\n')}\n${REWRITE_HINT}`;
}
