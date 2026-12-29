import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const ISSUE_FIELDS_MARKER = '<!-- issue-fields-gate -->';
export const RELAY_FEEDBACK_BOT_LOGIN = 'cairn-feedback-bot[bot]';

export function isRelayUserFeedbackIssue(issue) {
  const labels = (issue.labels ?? []).map((label) =>
    typeof label === 'string' ? label : label?.name,
  );
  return (
    labels.includes('user-feedback') &&
    !labels.includes('ready-for-agent') &&
    issue.user?.login === RELAY_FEEDBACK_BOT_LOGIN
  );
}

export function missingIssueFields(issue) {
  if (isRelayUserFeedbackIssue(issue)) return [];
  const missing = [];
  if (!issue.type?.name) missing.push('type (Bug, Feature or Task)');
  const priority = (issue.issue_field_values ?? []).find(
    (value) => value.issue_field_name === 'Priority',
  );
  if (!priority?.single_select_option?.name) missing.push('Priority (P0, P1, P2 or P3)');
  return missing;
}

export function issueFieldsNote(missing) {
  return `${ISSUE_FIELDS_MARKER}\nThis issue was automatically closed because it has no ${missing.join(' and no ')}. Set both native fields in the sidebar to reopen it automatically (see docs/ops/landing.md), or create issues with \`node scripts/ops/landing/issue-create.mjs --type <Bug|Feature|Task> --priority <P0|P1|P2|P3> --title "..."\`.`;
}

export function reconcileIssueNote({
  issue,
  comments,
  createComment,
  updateComment,
  deleteComment,
  closeIssue,
  reopenIssue,
}) {
  const notes = comments.filter((comment) => comment.body?.includes(ISSUE_FIELDS_MARKER));
  const missing = missingIssueFields(issue);
  const state = issue.state ?? 'open';

  if (state === 'closed') {
    if (notes.length === 0) return 'skipped-closed';
    if (missing.length === 0) {
      for (const note of notes) deleteComment(note.id);
      if (issue.state_reason === 'not_planned') {
        reopenIssue?.();
        return 'reopened';
      }
      return 'deleted';
    }
    const body = issueFieldsNote(missing);
    const [note] = notes;
    if (note.body === body) return 'unchanged';
    updateComment(note.id, body);
    return 'updated';
  }

  if (missing.length === 0) {
    for (const note of notes) deleteComment(note.id);
    return notes.length > 0 ? 'deleted' : 'complete';
  }

  const body = issueFieldsNote(missing);
  const [note] = notes;
  if (!note) createComment(body);
  else if (note.body !== body) updateComment(note.id, body);
  closeIssue?.();
  return 'closed';
}

function gh(args, payload) {
  const stdout = execFileSync('gh', ['api', ...args, ...(payload ? ['--input', '-'] : [])], {
    encoding: 'utf8',
    input: payload ? JSON.stringify(payload) : undefined,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function run({ GITHUB_REPOSITORY: repo, ISSUE_NUMBER: number }) {
  if (!repo || !number) throw new Error('GITHUB_REPOSITORY and ISSUE_NUMBER are required');
  const issues = `repos/${repo}/issues`;
  const issue = gh([`${issues}/${number}`]);
  if (issue.pull_request) {
    console.log(`[issue-fields-gate] #${number} skipped`);
    return;
  }
  const result = reconcileIssueNote({
    issue,
    comments: gh(['--paginate', `${issues}/${number}/comments`]),
    createComment: (body) => gh(['-X', 'POST', `${issues}/${number}/comments`], { body }),
    updateComment: (id, body) => gh(['-X', 'PATCH', `${issues}/comments/${id}`], { body }),
    deleteComment: (id) => gh(['-X', 'DELETE', `${issues}/comments/${id}`]),
    closeIssue: () =>
      gh(['-X', 'PATCH', `${issues}/${number}`], {
        state: 'closed',
        state_reason: 'not_planned',
      }),
    reopenIssue: () => gh(['-X', 'PATCH', `${issues}/${number}`], { state: 'open' }),
  });
  console.log(`[issue-fields-gate] #${number} ${result}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run(process.env);
