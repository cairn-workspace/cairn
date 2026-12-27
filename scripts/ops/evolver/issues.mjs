import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function fingerprintFailureBucket(bucket) {
  const key = `${bucket.suite ?? 'unknown'}|${bucket.where ?? 'general'}|${bucket.why ?? 'failed'}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `eval-bug-${digest}`;
}

export function buildEvalBugIssues(failureMap, options = {}) {
  const minCount = options.minCount ?? 1;
  const model = options.model ?? 'unspecified';
  const commitSha = options.commitSha ?? null;
  const issues = [];
  for (const bucket of failureMap) {
    if ((bucket.count ?? 0) < minCount) continue;
    const fingerprint = fingerprintFailureBucket(bucket);
    const plural = bucket.count === 1 ? '' : 's';
    const title = `[eval-bug] ${bucket.suite}/${bucket.where}: ${bucket.why} (${bucket.count} case${plural})`;
    const caseList = (bucket.caseIds ?? []).map((id) => `- \`${id}\``).join('\n');
    const body = [
      `Automated failure-clustered eval regression report for \`${bucket.suite}\` (\`${bucket.where}\` / \`${bucket.why}\`).`,
      '',
      '## Cluster Summary',
      `- **Suite:** \`${bucket.suite}\``,
      `- **Where:** \`${bucket.where}\``,
      `- **Why:** \`${bucket.why}\``,
      `- **Failures:** ${bucket.count}`,
      `- **Model:** \`${model}\``,
      ...(commitSha ? [`- **Commit:** \`${commitSha}\``] : []),
      '',
      '## Failing Cases',
      caseList || '- (none recorded)',
      '',
      '## Acceptance Criteria',
      '- Reproduce against the failing cases without modifying `eval/**` or `scripts/ops/evolver/**`.',
      '- Verify candidate gate passes (`dev > 0` delta with `0` holdout regression).',
      '',
      `<!-- cairn-eval-bug:v1 fingerprint=${fingerprint} suite=${bucket.suite} where=${bucket.where} why=${bucket.why} -->`,
    ].join('\n');
    issues.push({
      fingerprint,
      title,
      body,
      labels: ['eval-bug'],
      suite: bucket.suite,
      where: bucket.where,
      why: bucket.why,
      count: bucket.count,
      caseIds: [...(bucket.caseIds ?? [])],
    });
  }
  return issues;
}

export async function syncEvalBugIssues(issues, deps) {
  const existing = await deps.listOpenIssues();
  const byFingerprint = new Map();
  for (const item of existing) {
    const match = /fingerprint=(eval-bug-[0-9a-f]{12})/.exec(String(item.body ?? ''));
    if (match?.[1] && !byFingerprint.has(match[1])) {
      byFingerprint.set(match[1], item);
    }
  }
  const actions = [];
  for (const issue of issues) {
    const matched = byFingerprint.get(issue.fingerprint);
    if (matched !== undefined) {
      const plural = issue.count === 1 ? '' : 's';
      const updateBody = [
        `Failure cluster \`${issue.fingerprint}\` reproduced (${issue.count} failing case${plural}):`,
        '',
        issue.caseIds.map((id) => `- \`${id}\``).join('\n'),
      ].join('\n');
      if (!deps.dryRun) {
        await deps.commentIssue(matched.number, updateBody);
      }
      actions.push({ action: 'updated', number: matched.number, fingerprint: issue.fingerprint });
    } else {
      const created = deps.dryRun ? { number: null } : await deps.createIssue(issue);
      actions.push({
        action: 'created',
        number: created?.number ?? null,
        fingerprint: issue.fingerprint,
      });
    }
  }
  return actions;
}

export function createGhIssueAdapter(repo) {
  return {
    async listOpenIssues() {
      const { stdout } = await execFileAsync('gh', [
        'issue',
        'list',
        '--repo',
        repo,
        '--state',
        'open',
        '--label',
        'eval-bug',
        '--limit',
        '100',
        '--json',
        'number,body',
      ]);
      return JSON.parse(stdout || '[]');
    },
    async createIssue(payload) {
      const args = [
        'issue',
        'create',
        '--repo',
        repo,
        '--title',
        payload.title,
        '--body',
        payload.body,
        '--type',
        'Bug',
      ];
      for (const label of payload.labels) args.push('--label', label);
      const { stdout } = await execFileAsync('gh', args);
      const match = /\/issues\/(\d+)/.exec(stdout);
      return { number: match?.[1] ? Number(match[1]) : null };
    },
    async commentIssue(number, body) {
      await execFileAsync('gh', [
        'issue',
        'comment',
        String(number),
        '--repo',
        repo,
        '--body',
        body,
      ]);
    },
  };
}
