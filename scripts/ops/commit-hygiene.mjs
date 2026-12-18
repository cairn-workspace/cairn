import { readFileSync } from 'node:fs';
import { pushViolation } from '../../packages/shared/src/commit-identity.ts';
import { commitSubjectViolation } from '../../packages/shared/src/commit-subject.ts';
import { runGit } from './integrate-slice.mjs';

const POLICY = JSON.parse(
  readFileSync(new URL('../../packages/shared/commit-identity.json', import.meta.url), 'utf8'),
);

const REWRITE_HINT =
  'Reword the commit and reset its author, then ship again: ' +
  '`git rebase <base> --exec "git commit --amend --reset-author -m \'<type(scope): what changed>\'"` ' +
  '(use `git rebase -i` on a commit that needs its own message). The author must be the configured GitHub identity.';

export function taskCommitViolations(cwd, baseRef) {
  const log = runGit(cwd, [
    'log',
    '--no-merges',
    '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1e',
    `${baseRef}..HEAD`,
  ]).out;
  const violations = [];
  for (const entry of log.split('\x1e').map((part) => part.trim())) {
    if (entry === '') continue;
    const [sha, an, ae, cn, ce, subject] = entry.split('\x1f');
    const reason =
      pushViolation(POLICY, [
        {
          sha: sha.slice(0, 9),
          author: { name: an, email: ae },
          committer: { name: cn, email: ce },
          parents: 1,
        },
      ]) ?? commitSubjectViolation(subject ?? '');
    if (reason !== null) violations.push(`${sha.slice(0, 9)} ${reason}`);
  }
  return violations;
}

export function refusalMessage(violations) {
  return `Refusing to ship: the task's commits would land with an identity or subject that does not describe the change:\n${violations.map((line) => `  - ${line}`).join('\n')}\n${REWRITE_HINT}`;
}
