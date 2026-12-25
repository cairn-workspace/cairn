#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOLD_LABEL = 'coordinator-hold';

export function pullRequestOfQueueRef(ref) {
  return /\/pr-(\d+)-[0-9a-f]+$/.exec(ref)?.[1] ?? null;
}

function fetchLabelsViaGh({ repo, prNumber }) {
  return execFileSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/issues/${prNumber}/labels`, '--jq', '.[].name'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
    .split('\n')
    .filter(Boolean);
}

export function runHoldLabelGate({ repo, ref, fetchLabels = fetchLabelsViaGh }) {
  const prNumber = pullRequestOfQueueRef(ref);
  if (prNumber === null) {
    return { ok: false, message: `FAIL: no pull request number in the merge queue ref "${ref}"` };
  }
  if (fetchLabels({ repo, prNumber }).includes(HOLD_LABEL)) {
    return {
      ok: false,
      message: `FAIL: #${prNumber} carries "${HOLD_LABEL}"; its author is waiting for an answer. Read the pull request, and queue it again only after the author removes the label`,
    };
  }
  return { ok: true, message: `PASS (#${prNumber} is not on hold)` };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const { ok, message } = runHoldLabelGate({
    repo: process.env.GITHUB_REPOSITORY ?? '',
    ref: process.env.GITHUB_REF ?? '',
  });
  (ok ? console.log : console.error)(`[hold-label-gate] ${message}`);
  process.exit(ok ? 0 : 1);
}
