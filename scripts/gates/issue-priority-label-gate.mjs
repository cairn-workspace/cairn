import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PRIORITY_LABELS = ['p0', 'p1', 'p2'];
export const ISSUE_PRIORITY_MARKER = '<!-- issue-priority-label-gate -->';

function labelName(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof entry.name === 'string') return entry.name;
  return '';
}

export function evaluateIssuePriorityLabels(labels) {
  const present = new Set((labels ?? []).map(labelName));
  const levels = PRIORITY_LABELS.filter((level) => present.has(level));
  if (levels.length === 1) {
    return { ok: true, status: 'valid', levels, comment: null };
  }
  if (levels.length === 0) {
    return {
      ok: false,
      status: 'missing',
      levels,
      comment: `${ISSUE_PRIORITY_MARKER}\nThis open issue needs exactly one priority label (\`p0\`, \`p1\`, or \`p2\`), but currently has none. Please add one.`,
    };
  }
  const formatted = levels.map((level) => `\`${level}\``).join(', ');
  return {
    ok: false,
    status: 'multiple',
    levels,
    comment: `${ISSUE_PRIORITY_MARKER}\nThis open issue must have exactly one priority label (\`p0\`, \`p1\`, or \`p2\`), but currently has ${formatted}. Please keep only one.`,
  };
}

export async function reconcileIssuePriorityComment({
  labels,
  comments,
  createComment,
  updateComment,
  deleteComment,
}) {
  const evaluation = evaluateIssuePriorityLabels(labels);
  const existing = (comments ?? []).filter(
    (comment) => typeof comment?.body === 'string' && comment.body.includes(ISSUE_PRIORITY_MARKER),
  );
  if (evaluation.ok) {
    for (const comment of existing) {
      await deleteComment(comment.id);
    }
    return { action: existing.length > 0 ? 'deleted' : 'noop', evaluation };
  }
  if (existing.length === 0) {
    await createComment(evaluation.comment);
    return { action: 'created', evaluation };
  }
  const [primary, ...duplicates] = existing;
  for (const extra of duplicates) {
    await deleteComment(extra.id);
  }
  if (primary.body === evaluation.comment) {
    return { action: 'unchanged', evaluation };
  }
  await updateComment(primary.id, evaluation.comment);
  return { action: 'updated', evaluation };
}

function ghJson(args, input) {
  const stdout = execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

async function runFromEnv(env = process.env) {
  const repo = env.GITHUB_REPOSITORY;
  const issueNumber = env.ISSUE_NUMBER;
  if (!repo || !issueNumber) {
    throw new Error('GITHUB_REPOSITORY and ISSUE_NUMBER are required');
  }
  const issue = ghJson(['api', `repos/${repo}/issues/${issueNumber}`]);
  if (issue?.state !== 'open' || issue.pull_request) {
    console.log(
      `[issue-priority-label-gate] skipped #${issueNumber} (state=${issue?.state ?? 'unknown'})`,
    );
    return;
  }
  const comments =
    ghJson(['api', '--paginate', `repos/${repo}/issues/${issueNumber}/comments`]) ?? [];
  const result = await reconcileIssuePriorityComment({
    labels: issue.labels ?? [],
    comments,
    createComment: async (body) => {
      ghJson(
        ['api', '--method', 'POST', `repos/${repo}/issues/${issueNumber}/comments`, '--input', '-'],
        JSON.stringify({ body }),
      );
    },
    updateComment: async (id, body) => {
      ghJson(
        ['api', '--method', 'PATCH', `repos/${repo}/issues/comments/${id}`, '--input', '-'],
        JSON.stringify({ body }),
      );
    },
    deleteComment: async (id) => {
      ghJson(['api', '--method', 'DELETE', `repos/${repo}/issues/comments/${id}`]);
    },
  });
  console.log(
    `[issue-priority-label-gate] #${issueNumber} status=${result.evaluation.status} action=${result.action}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runFromEnv();
}
