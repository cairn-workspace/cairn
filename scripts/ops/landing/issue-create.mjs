import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ALLOWED_ISSUE_TYPES = ['Bug', 'Feature', 'Task'];
export const ALLOWED_PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const DEFAULT_REPO = 'cairn-workspace/cairn';

export function parseIssueCreateArgs(argv) {
  const out = {
    repo: DEFAULT_REPO,
    title: '',
    type: '',
    priority: '',
    body: '',
    bodyFile: '',
    labels: [],
    parent: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--repo') out.repo = next();
    else if (arg === '--title') out.title = next();
    else if (arg === '--type') out.type = next();
    else if (arg === '--priority') out.priority = next();
    else if (arg === '--body') out.body = next();
    else if (arg === '--body-file') out.bodyFile = next();
    else if (arg === '--label') out.labels.push(next());
    else if (arg === '--parent') out.parent = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

export function validateIssueCreateInput(input) {
  const title = String(input?.title ?? '').trim();
  if (!title) throw new Error('Missing required --title');
  if (!ALLOWED_ISSUE_TYPES.includes(input?.type)) {
    throw new Error(`--type must be one of ${ALLOWED_ISSUE_TYPES.join(', ')}`);
  }
  if (!ALLOWED_PRIORITIES.includes(input?.priority)) {
    throw new Error(`--priority must be one of ${ALLOWED_PRIORITIES.join(', ')}`);
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(String(input?.repo ?? DEFAULT_REPO))) {
    throw new Error('--repo must be in owner/name format');
  }
  if (input?.body && input?.bodyFile) {
    throw new Error('Pass either --body or --body-file, not both');
  }
  if (input?.parent !== undefined && input?.parent !== '') {
    if (!/^\d+$/.test(String(input.parent))) {
      throw new Error('--parent must be a positive issue number');
    }
  }
}

export function buildCreateIssueInput({ input, metadata, bodyText = '' }) {
  validateIssueCreateInput(input);
  const typeNode = (metadata?.issueTypes ?? []).find((node) => node.name === input.type);
  if (!typeNode?.id) throw new Error(`Issue type not found on repository: ${input.type}`);
  const priorityField = (metadata?.issueFields ?? []).find((node) => node.name === 'Priority');
  if (!priorityField?.id) throw new Error('Organization Issue Field "Priority" not found');
  const priorityOption = (priorityField.options ?? []).find(
    (option) => option.name === input.priority,
  );
  if (!priorityOption?.id) {
    throw new Error(`Priority option not found: ${input.priority}`);
  }
  const payload = {
    repositoryId: metadata.repositoryId,
    title: String(input.title).trim(),
    body: bodyText,
    issueTypeId: typeNode.id,
    issueFields: [{ fieldId: priorityField.id, singleSelectOptionId: priorityOption.id }],
  };
  const labelNames = [
    ...new Set((input.labels ?? []).map((l) => String(l).trim()).filter(Boolean)),
  ];
  if (labelNames.length > 0) {
    const labelIds = labelNames.map((name) => {
      const node = (metadata?.labels ?? []).find((item) => item.name === name);
      if (!node?.id) throw new Error(`Label not found on repository: ${name}`);
      return node.id;
    });
    payload.labelIds = labelIds;
  }
  if (input.parent) {
    if (!metadata?.parentIssueId) throw new Error(`Parent issue not found: #${input.parent}`);
    payload.parentIssueId = metadata.parentIssueId;
  }
  return payload;
}

function gql(query, variables = {}) {
  const stdout = execFileSync('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query, variables }),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const parsed = JSON.parse(stdout);
  if (parsed.errors?.length) {
    throw new Error(parsed.errors.map((e) => e.message).join('; '));
  }
  return parsed.data;
}

function main(argv) {
  const input = parseIssueCreateArgs(argv);
  validateIssueCreateInput(input);
  const bodyText = input.bodyFile ? readFileSync(input.bodyFile, 'utf8') : input.body;
  const [owner, name] = input.repo.split('/');
  const parentSelection = input.parent
    ? `parent: issue(number: ${Number(input.parent)}) { id }`
    : '';
  const data = gql(
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        id
        issueTypes(first: 20) { nodes { id name } }
        labels(first: 100) { nodes { id name } }
        ${parentSelection}
      }
      organization(login: $owner) {
        issueFields(first: 20) {
          nodes {
            ... on IssueFieldSingleSelect { id name options { id name } }
          }
        }
      }
    }`,
    { owner, name },
  );
  const metadata = {
    repositoryId: data.repository.id,
    issueTypes: data.repository.issueTypes.nodes,
    labels: data.repository.labels.nodes,
    issueFields: data.organization.issueFields.nodes,
    parentIssueId: data.repository.parent?.id ?? null,
  };
  const createInput = buildCreateIssueInput({ input, metadata, bodyText });
  const result = gql(
    `mutation($input: CreateIssueInput!) {
      createIssue(input: $input) {
        issue { number url }
      }
    }`,
    { input: createInput },
  );
  console.log(
    JSON.stringify({
      number: result.createIssue.issue.number,
      url: result.createIssue.issue.url,
      type: input.type,
      priority: input.priority,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
