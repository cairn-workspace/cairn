import { execFileSync } from 'node:child_process';

function gh(args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function fetchPullRequestTexts({ repo, prNumber }) {
  const issue = `repos/${repo}/issues/${prNumber}`;
  const comments = gh(['--paginate', `${issue}/comments`, '--jq', '.[].body']);
  return {
    body: gh([issue, '--jq', '.body // ""']),
    comments: comments.length > 0 ? [comments] : [],
  };
}
