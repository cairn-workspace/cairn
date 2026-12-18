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
const STUB_LLM_URL = process.env.STUB_LLM_URL ?? 'http://127.0.0.1:8921/v1';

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

const providerId = 'stub-gw-700';
const prov = await jpost(`/api/teams/${teamId}/providers`, {
  providerId,
  label: 'Stub Gateway 700',
  baseUrl: STUB_LLM_URL,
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

const project = await jpost('/api/projects', { name: '审核探针 700' });
if (project.status !== 201)
  throw new Error(`project status=${project.status} body=${JSON.stringify(project.body)}`);
const projectId = project.body.id ?? project.body.projectId ?? project.body.record?.id;
if (!projectId) throw new Error(`project missing id in ${JSON.stringify(project.body)}`);

async function seedTodo(title, spec, planText) {
  const todo = await jpost(`/api/projects/${projectId}/todos`, { title, spec });
  if (todo.status !== 201)
    throw new Error(`todo status=${todo.status} body=${JSON.stringify(todo.body)}`);
  const todoId = todo.body.id ?? todo.body.record?.id;
  if (!todoId) throw new Error(`todo missing id in ${JSON.stringify(todo.body)}`);
  const build = await jpost(`/api/projects/${projectId}/builds`, {
    todoIds: [todoId],
    withPlan: true,
  });
  if (build.status !== 201)
    throw new Error(`build status=${build.status} body=${JSON.stringify(build.body)}`);
  const buildId = build.body.builds?.[0]?.id;
  if (!buildId) throw new Error(`build missing id in ${JSON.stringify(build.body)}`);
  const claim = await jpost('/api/machine/tasks/claim', {}, machineTokenRef.token);
  const planStep = claim.body?.step?.step ?? claim.body?.step;
  if (!planStep || (planStep.kind !== 'plan' && planStep.kind !== 'session')) {
    throw new Error(`plan claim failed body=${JSON.stringify(claim.body)}`);
  }
  if (planStep.kind === 'plan') {
    const urls = await fetch(`${SERVER}/api/machine/upload-urls/${planStep.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${machineTokenRef.token}`,
      },
      body: JSON.stringify({ files: [{ name: 'plan.md' }] }),
    });
    if (urls.status !== 200) throw new Error(`upload-urls status=${urls.status}`);
    const { uploads } = await urls.json();
    const put = await fetch(`${SERVER}${uploads[0].url.replace(/^https?:\/\/[^/]+/, '')}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${machineTokenRef.token}`,
        'content-type': 'text/markdown',
      },
      body: planText,
    });
    if (put.status !== 200) throw new Error(`put status=${put.status}`);
  }
  const done = await jpost(
    `/api/machine/done/${planStep.id}`,
    planStep.kind === 'session'
      ? { status: 'success', hasChanges: false, sessionId: `sess-plan-${todoId}` }
      : { status: 'success', sessionId: `sess-plan-${todoId}` },
    machineTokenRef.token,
  );
  if (done.status !== 200) throw new Error(`done status=${done.status}`);
  const todoFace = await jget(`/api/todos/${todoId}`);
  if (todoFace.body.phase !== 'confirm' && todoFace.body.phase !== 'done') {
    throw new Error(`expected phase=confirm|done for ${title}, got ${todoFace.body.phase}`);
  }
  return { todoId, buildId };
}

const enrolled = await enrollVerifyMachine(SERVER, {
  teamId,
  name: 'review-700-mbp',
  cliVersion: '0.1.0',
});
const machineTokenRef = { token: enrolled.token };

const PLAN_A = '# plan v1（场景 A：blocking verdict 提取）\n\n## Changes\n- 加 parseInput\n';
const PLAN_B =
  '# plan v1（场景 B：EXTRACT-FAIL-MARKER 提取失败）\n\n## Changes\n- 加 parseInput\n';
const a = await seedTodo('审核探针', '写一段示例代码供 AI 审核', PLAN_A);
const b = await seedTodo('提取失败探针', '写一段示例代码供 AI 审核（提取失败场景）', PLAN_B);

process.stdout.write(
  `${JSON.stringify({
    todoA: a.todoId,
    buildA: a.buildId,
    todoB: b.todoId,
    buildB: b.buildId,
    machineToken: machineTokenRef.token,
    machineId: enrolled.machineId,
    teamId,
  })}\n`,
);
