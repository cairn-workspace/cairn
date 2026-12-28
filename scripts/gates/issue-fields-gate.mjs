import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const ISSUE_FIELDS_MARKER = '<!-- issue-fields-gate -->';

export function isUserFeedbackIssue(issue) {
  return (issue.labels ?? []).some(
    (label) => (typeof label === 'string' ? label : label?.name) === 'user-feedback',
  );
}

export function missingIssueFields(issue) {
  if (isUserFeedbackIssue(issue)) return [];
  const missing = [];
  if (!issue.type?.name) missing.push('type (Bug, Feature or Task)');
  const priority = (issue.issue_field_values ?? []).find(
    (value) => value.issue_field_name === 'Priority',
  );
  if (!priority?.single_select_option?.name) missing.push('Priority (P0, P1, P2 or P3)');
  return missing;
}

export function issueFieldsNote(missing) {
  return `${ISSUE_FIELDS_MARKER}\nThis issue has no ${missing.join(' and no ')}. Set it in the sidebar (see docs/ops/landing.md; re-run \`node scripts/gates/issue-fields-gate.mjs\`); this note then goes away.`;
}

export function reconcileIssueNote({
  issue,
  comments,
  createComment,
  updateComment,
  deleteComment,
}) {
  const notes = comments.filter((comment) => comment.body?.includes(ISSUE_FIELDS_MARKER));
  const missing = missingIssueFields(issue);
  if (missing.length === 0) {
    for (const note of notes) deleteComment(note.id);
    return notes.length > 0 ? 'deleted' : 'complete';
  }
  const body = issueFieldsNote(missing);
  const [note] = notes;
  if (!note) {
    createComment(body);
    return 'created';
  }
  if (note.body === body) return 'unchanged';
  updateComment(note.id, body);
  return 'updated';
}

function gh(args, body) {
  const stdout = execFileSync('gh', ['api', ...args, ...(body ? ['--input', '-'] : [])], {
    encoding: 'utf8',
    input: body && JSON.stringify({ body }),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function run({ GITHUB_REPOSITORY: repo, ISSUE_NUMBER: number }) {
  if (!repo || !number) throw new Error('GITHUB_REPOSITORY and ISSUE_NUMBER are required');
  const issues = `repos/${repo}/issues`;
  const issue = gh([`${issues}/${number}`]);
  if (issue.state !== 'open' || issue.pull_request) {
    console.log(`[issue-fields-gate] #${number} skipped`);
    return;
  }
  const result = reconcileIssueNote({
    issue,
    comments: gh(['--paginate', `${issues}/${number}/comments`]),
    createComment: (body) => gh(['-X', 'POST', `${issues}/${number}/comments`], body),
    updateComment: (id, body) => gh(['-X', 'PATCH', `${issues}/comments/${id}`], body),
    deleteComment: (id) => gh(['-X', 'DELETE', `${issues}/comments/${id}`]),
  });
  console.log(`[issue-fields-gate] #${number} ${result}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run(process.env);
