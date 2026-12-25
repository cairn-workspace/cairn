import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project, session, team } from '../src/db/schema.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { buildOarWorkerEvent } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const TOKEN = 'tok-project-folder';
const PROJECT = '01a0b880-dddd-7000-8000-000000000001';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function start(): TestServer {
  const s = bootServer({ authToken: TOKEN });
  disposables.push(() => s.dispose());
  s.db.insert(project).values({ id: PROJECT, teamId: s.team.id, name: 'Reports' }).run();
  return s;
}

function runner(s: TestServer, name: string): string {
  const id = insertMachine(s, { name });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, id, () => {}));
  return id;
}

async function eventOf(s: TestServer, earlier?: { prompt: string }) {
  const store = new OarStreamStore({ db: s.db, streamsDir: join(s.reposDir, 'oar-streams') });
  const { id } = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'claude',
  });
  if (earlier !== undefined) store.writeSessionMetadata(id, earlier);
  const next = () =>
    buildOarWorkerEvent(
      { db: s.db, store, secretBox: s.secretBox },
      {
        sessionId: id,
        runtime: 'claude',
        runEpoch: 1,
        clientMessageId: 'msg-1',
        prompt: 'Write the weekly report',
        projectId: PROJECT,
        runner: { id: 'machine-runner', name: 'runner' },
      },
    );
  return { first: next(), next };
}

describe('the folder of a project without a repository', () => {
  test('a new task gets it and keeps it after code is linked', async () => {
    const s = start();
    const { first, next } = await eventOf(s);
    expect(first).toMatchObject({ projectFolder: PROJECT });
    expect(first.workspace).toBeUndefined();
    s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'acme/shop' })
      .where(eq(project.id, PROJECT))
      .run();
    expect(next().projectFolder).toBe(PROJECT);
    expect((await eventOf(s)).first.projectFolder).toBeUndefined();
  });

  test('a task that began in a scratch folder stays there', async () => {
    const { first } = await eventOf(start(), { prompt: 'an earlier turn' });
    expect(first.projectFolder).toBeUndefined();
  });

  test('the next task goes to the computer that holds the files, however busy it is', async () => {
    const s = start();
    const idle = runner(s, 'idle');
    const holder = runner(s, 'holder');
    s.db.update(team).set({ defaultMachineId: idle }).where(eq(team.id, s.team.id)).run();
    const insert = (id: string, projectId: string | null) =>
      s.db
        .insert(session)
        .values({
          id,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'opencode',
          machineId: holder,
          projectId,
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
    insert('in-the-project', PROJECT);
    for (const id of ['other-1', 'other-2', 'other-3']) insert(id, null);
    const res = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Go on', projectId: PROJECT, clientMessageId: 'go-on' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { machineId: string }).machineId).toBe(holder);
  });
});
