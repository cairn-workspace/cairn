import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { enrollVerifyMachine } from './enroll-machine.mjs';
import { requireStack } from './stack-record.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const SERVER = stack.api;

async function jget(path) {
  const res = await fetch(`${SERVER}${path}`);
  return { status: res.status, body: await res.json() };
}
async function jpost(path, body, token, method = 'POST', extraHeaders = {}) {
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = await res.text();
  }
  return { status: res.status, body: parsed };
}

const teams = await jget('/api/teams');
if (teams.status !== 200 || !teams.body?.[0]) throw new Error(`teams status=${teams.status}`);
const teamId = teams.body[0].id;

const providerId = 'stub-gw';
const prov = await jpost(`/api/teams/${teamId}/providers`, {
  providerId,
  label: 'Stub Gateway',
  baseUrl: 'http://127.0.0.1:9/v1',
  api: 'openai-completions',
  authHeader: true,
  compat: { supportsDeveloperRole: false },
  models: [{ id: 'stub-model', name: 'stub-model' }],
});
if (prov.status !== 201 && prov.status !== 200 && prov.status !== 409) {
  throw new Error(`provider status=${prov.status} body=${JSON.stringify(prov.body)}`);
}

const taskModel = await jpost(`/api/teams/${teamId}/top-models`, {
  models: [{ provider: providerId, modelId: 'stub-model', thinkingLevel: null }],
}, undefined, 'PUT', { origin: new URL(SERVER).origin });
if (taskModel.status !== 200) {
  throw new Error(`task model status=${taskModel.status} body=${JSON.stringify(taskModel.body)}`);
}

const project = await jpost('/api/projects', { name: '审核探针' });
if (project.status !== 201) throw new Error(`project status=${project.status} body=${JSON.stringify(project.body)}`);
const projectId = project.body.id ?? project.body.projectId ?? project.body.record?.id;
if (!projectId) throw new Error(`project missing id in ${JSON.stringify(project.body)}`);

const todo = await jpost(`/api/projects/${projectId}/todos`, {
  title: '审核探针',
  spec: '写一段示例代码供 AI 审核',
});
if (todo.status !== 201) throw new Error(`todo status=${todo.status} body=${JSON.stringify(todo.body)}`);
const todoId = todo.body.id ?? todo.body.record?.id;
if (!todoId) throw new Error(`todo missing id in ${JSON.stringify(todo.body)}`);

const build = await jpost(`/api/projects/${projectId}/builds`, {
  todoIds: [todoId],
  withPlan: true,
});
if (build.status !== 201) throw new Error(`build status=${build.status} body=${JSON.stringify(build.body)}`);
const buildId = build.body.builds?.[0]?.id;
if (!buildId) throw new Error(`build missing id in ${JSON.stringify(build.body)}`);

const enrolled = await enrollVerifyMachine(SERVER, {
  teamId,
  name: 'review-mbp',
  cliVersion: '0.1.0',
});
const machineToken = enrolled.token;

await jpost('/api/machine/presence', {}, machineToken);
const claim = await jpost('/api/machine/tasks/claim', {}, machineToken);

const planStep = claim.body?.step?.step ?? claim.body?.step;
if (!planStep || (planStep.kind !== 'plan' && planStep.kind !== 'session')) {
  throw new Error(`plan claim failed body=${JSON.stringify(claim.body)}`);
}

if (planStep.kind === 'plan') {
  const urls = await fetch(`${SERVER}/api/machine/upload-urls/${planStep.id}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${machineToken}`,
    },
    body: JSON.stringify({ files: [{ name: 'plan.md' }] }),
  });
  const urlsText = await urls.text();
  if (urls.status !== 200) {
    throw new Error(`upload-urls status=${urls.status} body=${urlsText}`);
  }
  const { uploads } = JSON.parse(urlsText);
  const up = uploads[0];
  const put = await fetch(`${SERVER}${up.url.replace(/^https?:\/\/[^/]+/, '')}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${machineToken}`, 'content-type': 'text/markdown' },
    body: '# plan v1\n\n审核探针方案\n',
  });
  if (put.status !== 200) throw new Error(`put status=${put.status}`);
}

const done = await jpost(
  `/api/machine/done/${planStep.id}`,
  planStep.kind === 'session' ? { status: 'success', hasChanges: false } : { status: 'success' },
  machineToken,
);
if (done.status !== 200) throw new Error(`done status=${done.status} body=${JSON.stringify(done.body)}`);

const todoFace = await jget(`/api/todos/${todoId}`);
if (todoFace.body.phase !== 'confirm' && todoFace.body.phase !== 'done') {
  throw new Error(`expected phase=confirm|done, got ${todoFace.body.phase}`);
}

process.stdout.write(
  `${JSON.stringify({ todoId, machineToken, buildId, teamId })}\n`,
);
