import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runGit } from '../src/lib/git.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-local-project-idle-spill';
const disposables: Array<() => void> = [];
const tempDirs: string[] = [];
const ORIGIN = 'https://github.com/octo/spill.git';
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'spill-test',
  GIT_AUTHOR_EMAIL: 'spill@localhost',
  GIT_COMMITTER_NAME: 'spill-test',
  GIT_COMMITTER_EMAIL: 'spill@localhost',
};

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeRepo(originUrl?: string): Promise<string> {
  const dir = makeTestTempDir('cairn-spill-repo-');
  tempDirs.push(dir);
  await runGit(['init', '-b', 'main', dir], { env: GIT_ENV });
  writeFileSync(join(dir, 'README.md'), '# spill\n');
  await runGit(['add', '.'], { cwd: dir, env: GIT_ENV });
  await runGit(['commit', '-m', 'init'], { cwd: dir, env: GIT_ENV });
  if (originUrl !== undefined) {
    await runGit(['remote', 'add', 'origin', originUrl], { cwd: dir, env: GIT_ENV });
  }
  return realpathSync(dir);
}

const headers = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

async function setup(originUrl?: string) {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const owner = insertMachine(s, { name: 'b-owner' });
  const other = insertMachine(s, { name: 'a-other' });
  for (const id of [owner, other]) {
    disposables.unshift(s.machineHub.subscribeMachine(s.team.id, id, () => {}));
  }
  const created = await s.app.request('/api/projects', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'spill-project',
      kind: 'local',
      localPath: await makeRepo(originUrl),
      localMachineId: owner,
    }),
  });
  const { id: projectId } = (await created.json()) as { id: string };
  return { s, owner, other, projectId };
}

let sequence = 0;
async function dispatch(s: TestServer, projectId: string, body: Record<string, unknown> = {}) {
  sequence += 1;
  const response = await s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId,
      prompt: 'Work on the project',
      clientMessageId: `spill-${sequence}`,
      ...body,
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { machineId: string }).machineId;
}

describe('a local project with a git origin spills to an idle runner', () => {
  test('the owner machine is used while idle, then the idle runner takes the next task as a clone', async () => {
    const { s, owner, other, projectId } = await setup(ORIGIN);
    expect(await dispatch(s, projectId)).toBe(owner);
    expect(await dispatch(s, projectId)).toBe(other);
  });

  test('with every runner busy the least busy takes the task and the owner machine wins ties', async () => {
    const { s, owner, other, projectId } = await setup(ORIGIN);
    const third = insertMachine(s, { name: 'c-third' });
    disposables.unshift(s.machineHub.subscribeMachine(s.team.id, third, () => {}));
    const placed = [];
    for (let i = 0; i < 6; i += 1) placed.push(await dispatch(s, projectId));
    expect(placed).toEqual([owner, other, third, owner, other, third]);
    expect(await dispatch(s, projectId)).toBe(owner);
  });

  test('a project without a git origin never spills', async () => {
    const { s, owner, projectId } = await setup();
    expect(await dispatch(s, projectId)).toBe(owner);
    expect(await dispatch(s, projectId)).toBe(owner);
    expect(await dispatch(s, projectId)).toBe(owner);
  });

  test('a runner that does not accept automatic tasks is not spilled to', async () => {
    const { s, owner, other, projectId } = await setup(ORIGIN);
    const { machine } = await import('../src/db/schema.js');
    const { eq } = await import('drizzle-orm');
    s.db.update(machine).set({ acceptsAutoDispatch: false }).where(eq(machine.id, other)).run();
    expect(await dispatch(s, projectId)).toBe(owner);
    expect(await dispatch(s, projectId)).toBe(owner);
  });

  test('an owner machine that does not accept automatic tasks hands them to another runner, but an explicit send still lands on it', async () => {
    const { s, owner, other, projectId } = await setup(ORIGIN);
    const { machine } = await import('../src/db/schema.js');
    const { eq } = await import('drizzle-orm');
    s.db.update(machine).set({ acceptsAutoDispatch: false }).where(eq(machine.id, owner)).run();
    expect(await dispatch(s, projectId)).toBe(other);
    expect(await dispatch(s, projectId, { machineId: owner })).toBe(owner);
  });
});
