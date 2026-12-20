import { type ArtifactListEntry, chiefDigestThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief as chiefTable, chiefThread, project, session, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  attachCoordinatorFile,
  attachOarWorkerFile,
} from '../src/services/conversations/agent-attachments.js';
import { bootServer, req, type TestServer } from './helpers.js';

const REPORT_V1 = Buffer.from('<html><body><h1>Acceptance v1</h1></body></html>', 'utf8');
const REPORT_V2 = Buffer.from('<html><body><h1>Acceptance v2</h1></body></html>', 'utf8');
const CHAT_PAGE = Buffer.from('<html><body><h1>Why it is fast</h1></body></html>', 'utf8');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function seedProject(s: TestServer, name: string): string {
  const id = newRecordId();
  s.db.insert(project).values({ id, name, teamId: s.team.id }).run();
  return id;
}

function seedCodeTask(s: TestServer, projectId: string, title: string, seqNum: number) {
  const todoId = newRecordId();
  const sessionId = newRecordId();
  const at = nowMs();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title,
      phase: 'done',
      phaseAt: at,
      seqNum,
      output: 'code',
      latestBuildId: sessionId,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return { todoId, sessionId };
}

function ensureChief(s: TestServer): string {
  const existing = s.db.select().from(chiefTable).where(eq(chiefTable.teamId, s.team.id)).get();
  if (existing !== undefined) return existing.id;
  const id = newRecordId();
  s.db
    .insert(chiefTable)
    .values({ id, userId: s.user.id, teamId: s.team.id, createdAt: nowMs() })
    .run();
  return id;
}

function seedThread(
  s: TestServer,
  input: { id?: string; projectId: string | null; title: string },
) {
  const chiefId = ensureChief(s);
  const id = input.id ?? newRecordId();
  const at = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: input.projectId,
      title: input.title,
      createdAt: at,
      updatedAt: at,
      sessionId: id,
      sessionOpenedAt: at,
    })
    .run();
  const row = s.db.select().from(chiefThread).where(eq(chiefThread.id, id)).get();
  if (row === undefined) throw new Error('missing seeded thread');
  return row;
}

function coordinatorDeps(s: TestServer) {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
}

function sendFromCoordinator(
  s: TestServer,
  thread: typeof chiefThread.$inferSelect,
  fileName: string,
  bytes: Buffer,
) {
  const turn = {
    id: newRecordId(),
    buildId: thread.id,
    status: 'claimed',
    scopeProjectId: thread.projectId,
    prompt: null,
  };
  return attachCoordinatorFile(coordinatorDeps(s), turn, thread, { fileName, bytes });
}

function deliverFromTask(
  s: TestServer,
  task: { todoId: string; sessionId: string },
  fileName: string,
  bytes: Buffer,
  requestId: string,
) {
  return attachOarWorkerFile(
    { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub },
    {
      sessionId: task.sessionId,
      requestId,
      todoId: task.todoId,
      fileName,
      contentBase64: bytes.toString('base64'),
    },
  );
}

async function made(s: TestServer, archived = false): Promise<ArtifactListEntry[]> {
  const res = await req(s.app, 'GET', archived ? '/api/artifacts?archived=1' : '/api/artifacts');
  expect(res.status).toBe(200);
  const body = (await res.json()) as { entries: ArtifactListEntry[] };
  return body.entries;
}

let clock = 1_797_500_000_000;

function tick(): void {
  clock += 60_000;
  vi.setSystemTime(clock);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('成果 lists every file an agent delivered', () => {
  test('a done code task that delivered an HTML report and a Coordinator chat file both appear', async () => {
    const s = bootServer();
    vi.useFakeTimers({ toFake: ['Date'] });
    tick();
    const cairn = seedProject(s, 'cairn');
    const task = seedCodeTask(s, cairn, 'Fix send flicker', 1);
    deliverFromTask(s, task, 'send-flicker-acceptance-report.html', REPORT_V1, 'r1');
    tick();
    const home = seedThread(s, { projectId: null, title: 'Coordinator' });
    const chat = sendFromCoordinator(s, home, 'skydive-speed-explained.html', CHAT_PAGE);
    tick();
    const latest = deliverFromTask(s, task, 'send-flicker-acceptance-report.html', REPORT_V2, 'r2');

    const entries = await made(s);

    expect(entries.map((entry) => entry.fileName)).toEqual([
      'send-flicker-acceptance-report.html',
      'skydive-speed-explained.html',
    ]);
    expect(entries[0]).toMatchObject({
      kind: 'page',
      attachmentId: latest.id,
      versionCount: 2,
      sizeBytes: REPORT_V2.length,
      updatedAt: clock,
      projectId: cairn,
      archived: false,
      source: { type: 'task', todoId: task.todoId, title: 'Fix send flicker' },
    });
    expect(entries[1]).toMatchObject({
      kind: 'page',
      attachmentId: chat.id,
      versionCount: 1,
      projectId: null,
      archived: false,
      source: { type: 'chat', threadId: home.id, title: 'Coordinator' },
    });
  });

  test('a file the Coordinator wrote in a side thread is no delivery', async () => {
    const s = bootServer();
    const cairn = seedProject(s, 'cairn');
    const task = seedCodeTask(s, cairn, 'Redesign the machines list', 2);
    deliverFromTask(s, task, 'machines-list-1440-light.png', PNG, 'shot');
    const chiefId = ensureChief(s);
    const digest = seedThread(s, {
      id: chiefDigestThreadId(chiefId),
      projectId: null,
      title: 'digest',
    });
    sendFromCoordinator(s, digest, 'digest-notes.md', Buffer.from('# notes\n', 'utf8'));

    const entries = await made(s);

    expect(entries.map((entry) => entry.fileName)).toEqual(['machines-list-1440-light.png']);
    expect(entries[0]?.kind).toBe('image');
  });

  test('files of an archived task, an archived thread or an archived project are under 已归档', async () => {
    const s = bootServer();
    const live = seedProject(s, 'live');
    const shelved = seedProject(s, 'shelved');
    const kept = seedCodeTask(s, live, 'Kept task', 3);
    const archivedTask = seedCodeTask(s, live, 'Archived task', 4);
    const inShelved = seedCodeTask(s, shelved, 'Task in archived project', 5);
    deliverFromTask(s, kept, 'kept.html', REPORT_V1, 'kept');
    deliverFromTask(s, archivedTask, 'archived-task.html', REPORT_V1, 'archived-task');
    deliverFromTask(s, inShelved, 'archived-project.html', REPORT_V1, 'archived-project');
    const channel = seedThread(s, { projectId: live, title: 'live' });
    sendFromCoordinator(s, channel, 'archived-thread.md', Buffer.from('# old\n', 'utf8'));
    const at = nowMs();
    s.db.update(todo).set({ archivedAt: at }).where(eq(todo.id, archivedTask.todoId)).run();
    s.db.update(project).set({ archivedAt: at }).where(eq(project.id, shelved)).run();
    s.db.update(chiefThread).set({ archivedAt: at }).where(eq(chiefThread.id, channel.id)).run();

    const current = await made(s);
    const archived = await made(s, true);

    expect(current.map((entry) => entry.fileName)).toEqual(['kept.html']);
    expect(current.every((entry) => !entry.archived)).toBe(true);
    expect(archived.map((entry) => entry.fileName).sort()).toEqual([
      'archived-project.html',
      'archived-task.html',
      'archived-thread.md',
    ]);
    expect(archived.every((entry) => entry.archived)).toBe(true);
  });
});
