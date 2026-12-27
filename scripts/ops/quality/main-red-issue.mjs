import { pathToFileURL } from 'node:url';

const LABELS = ['main-red', 'ready-for-agent'];
const LEVELS = ['P0', 'P1', 'P2'];
const PRIORITY_FIELD_ID = 51672464;
const ESCALATE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export const PRIORITIES = {
  'relay-deploy': 'P0',
  'runner-release': 'P0',
  'site-deploy': 'P0',
  'daily-eval': 'P1',
  'main-safety-net': 'P1',
  'nsh-build': 'P1',
  'nsh-canary': 'P1',
  'windows-test': 'P1',
  'cross-os-ci': 'P1',
  'nsh-cache': 'P2',
  'OAR drift': 'P2',
  'Weekly Clock-Skew Test': 'P2',
};

export function priorityOf(workflow, first, now) {
  const level = LEVELS.indexOf(PRIORITIES[workflow]);
  const waited = now - Date.parse(first.created_at) >= ESCALATE_AFTER_MS;
  return LEVELS[waited ? Math.max(0, level - 1) : level];
}

export const labelsOf = (known = []) => [...new Set([...known, ...LABELS])];
const BOT = 'github-actions[bot]';
const VERDICTS = new Set(['success', 'failure', 'timed_out', 'startup_failure']);
const SHOWN_LINES = 30;

export const titleOf = (workflow) => `[main-red] ${workflow} fails on main`;

export function standingOf(runs) {
  const judged = runs.filter((run) => run.event !== 'pull_request' && VERDICTS.has(run.conclusion));
  if (judged.length === 0) return { state: 'unknown' };
  const good = judged.findIndex((run) => run.conclusion === 'success');
  if (good === 0) return { state: 'green', latest: judged[0] };
  const failures = good === -1 ? judged : judged.slice(0, good);
  return {
    state: 'red',
    latest: failures[0],
    first: failures.at(-1),
    lastGood: good === -1 ? undefined : judged[good],
    failures: failures.length,
  };
}

export function errorLines(log) {
  const lines = log
    .split('\n')
    .map((line) =>
      line
        .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '')
        // biome-ignore lint/suspicious/noControlCharactersInRegex: logs carry terminal colours
        .replace(/\u001b\[[\d;]*m/g, '')
        .trimEnd(),
    )
    .filter(Boolean);
  const ends = lines.flatMap((line, i) => (/^##\[error\]Process completed/.test(line) ? [i] : []));
  return ends
    .flatMap((end) => {
      const start = lines.findLastIndex((line, i) => i < end && line === '##[endgroup]') + 1;
      const output = lines.slice(start, end);
      if (output.length <= SHOWN_LINES) return output;
      const half = SHOWN_LINES / 2;
      return [...output.slice(0, half), '…', ...output.slice(-half)];
    })
    .map((line) => line.slice(0, 300));
}

const commitLine = (run) =>
  `\`${run.head_sha.slice(0, 10)}\` ${run.display_title} ([run](${run.html_url}), ${run.created_at})`;

export function bodyOf(workflow, standing, failedJobs) {
  const { first, latest, lastGood, failures } = standing;
  return [
    `\`${workflow}\` is red on \`main\`. This issue is kept up to date and closes by itself when the workflow is green again.`,
    '',
    `- First failure: ${commitLine(first)}`,
    lastGood
      ? `- Last good run: ${commitLine(lastGood)}`
      : '- Last good run: none among the latest 100 runs',
    `- Latest failure: ${commitLine(latest)}`,
    `- Failures in a row: ${failures}${lastGood ? '' : ' or more'}`,
    ...failedJobs.flatMap(({ name, steps, errors }) => [
      '',
      `### ${name}${steps.length ? `: ${steps.join(', ')}` : ''}`,
      ...(errors.length
        ? ['', '```text', ...errors.map((line) => line.replaceAll('```', "'''")), '```']
        : []),
    ]),
    '',
    'Fix the cause and add a check that fails on the pull request, so it cannot land again.',
  ].join('\n');
}

export function planOf(standing, known) {
  if (standing.state === 'green') return known?.state === 'open' ? 'close' : 'none';
  if (standing.state !== 'red') return 'none';
  if (!known) return 'create';
  return known.state === 'open' ? 'update' : 'reopen';
}

async function main() {
  const option = (name) => process.argv[process.argv.indexOf(name) + 1];
  const id = option('--workflow');
  const dryRun = process.argv.includes('--dry-run');
  const call = async (path, fields, method = 'GET') => {
    const answer = await fetch(`https://api.github.com/repos/${option('--repo')}/${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
      },
      body: fields && JSON.stringify(fields),
    });
    if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${await answer.text()}`);
    return answer;
  };
  const read = async (path) => (await call(path)).json();
  const write = (method, path, fields) =>
    dryRun ? console.log(method, path, fields) : call(path, fields, method);

  const { name: workflow } = await read(`actions/workflows/${id}`);
  const { workflow_runs: runs } = await read(
    `actions/workflows/${id}/runs?branch=main&status=completed&per_page=100`,
  );
  const standing = standingOf(runs);
  const title = titleOf(workflow);
  const known = (
    await read(`issues?labels=main-red&state=all&creator=${encodeURIComponent(BOT)}&per_page=100`)
  ).find((issue) => issue.title === title);
  const plan = planOf(standing, known);
  console.log(`${workflow}: ${standing.state}, ${plan}${known ? ` #${known.number}` : ''}`);
  if (plan === 'none') return;
  if (plan === 'close') {
    await write('POST', `issues/${known.number}/comments`, {
      body: `Green again on \`main\` at ${commitLine(standing.latest)}.`,
    });
    await write('PATCH', `issues/${known.number}`, { state: 'closed', state_reason: 'completed' });
    return;
  }
  const { jobs } = await read(`actions/runs/${standing.latest.id}/jobs?per_page=100`);
  const failedJobs = await Promise.all(
    jobs
      .filter((job) => job.conclusion === 'failure' || job.conclusion === 'timed_out')
      .map(async (job) => ({
        name: job.name,
        steps: job.steps.filter((step) => step.conclusion === 'failure').map((step) => step.name),
        errors: errorLines(await (await call(`actions/jobs/${job.id}/logs`)).text()),
      })),
  );
  const body = bodyOf(workflow, standing, failedJobs);
  const labels = labelsOf(known?.labels.map(({ name }) => name));
  const written = known
    ? await write('PATCH', `issues/${known.number}`, { body, labels, type: 'Bug', state: 'open' })
    : await write('POST', 'issues', { title, body, labels, type: 'Bug' });
  const number = known?.number ?? (await written?.json())?.number;
  await write('POST', `issues/${number}/issue-field-values`, {
    issue_field_values: [
      { field_id: PRIORITY_FIELD_ID, value: priorityOf(workflow, standing.first, Date.now()) },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
