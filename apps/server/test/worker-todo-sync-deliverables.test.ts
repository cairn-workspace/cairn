import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  attachment,
  chiefMessage,
  chiefThread,
  session,
  todo as todoTable,
} from '../src/db/schema.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  announceDeliverables,
  parkOarWorkerTodoForQuestion,
  surfaceWorkerDeliverables,
  surfaceWorkerSessionAttachments,
} from '../src/services/oar/worker-todo-sync-deliverables.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

describe('worker-todo-sync-deliverables', () => {
  test('announceDeliverables deduplicates announced attachment IDs and persists metadata', () => {
    const storeState = new Map<string, Record<string, unknown>>();
    const store = {
      readSessionMetadata: (id: string) => storeState.get(id) ?? null,
      writeSessionMetadata: (id: string, meta: Record<string, unknown>) => {
        storeState.set(id, meta);
      },
    };
    expect(announceDeliverables(store, 'sess-1', [])).toEqual([]);
    expect(storeState.size).toBe(0);
    const items = [
      { id: 'att-1', fileName: 'report.pdf', mimeType: 'application/pdf', storageKey: 'k1' },
      { id: 'att-2', fileName: 'chart.png', mimeType: 'image/png', storageKey: 'k2' },
    ];
    expect(announceDeliverables(store, 'sess-1', items).map((x) => x.id)).toEqual([
      'att-1',
      'att-2',
    ]);
    expect(announceDeliverables(store, 'sess-1', items)).toEqual([]);
    expect(
      announceDeliverables(store, 'sess-1', [
        ...items,
        { id: 'att-3', fileName: 'notes.md', mimeType: 'text/markdown', storageKey: 'k3' },
      ]).map((x) => x.id),
    ).toEqual(['att-3']);
    expect(storeState.get('sess-1')?.announcedAttachmentIds).toEqual(['att-1', 'att-2', 'att-3']);
  });

  test('surfaceWorkerSessionAttachments publishes worker attachments once and sanitizes file names', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const threadId = 'thread-deliverables-1';
    seedThread(s, threadId);
    expect(
      surfaceWorkerSessionAttachments(
        { db: s.db, convHub: s.convHub },
        { sessionIds: [], teamId: s.team.id, projectId: null, threadId },
      ),
    ).toEqual({ deliverables: [], latestCreatedAt: null });

    s.db
      .insert(attachment)
      .values({
        id: 'att-worker-1',
        teamId: s.team.id,
        grantId: 'grant-worker-1',
        scope: 'deliverable',
        fileName: 'summary[v1]\nfinal.txt',
        mimeType: 'text/plain',
        sizeBytes: 42,
        storageKey: 'uploads/summary-v1.txt',
        createdBy: 'oar-session:sess-worker-1',
        createdAt: Date.now(),
      })
      .run();

    const published: string[] = [];
    vi.spyOn(s.convHub, 'publishMessage').mockImplementation((tid, msg) => {
      published.push(`${tid}:${msg.id}`);
    });
    const convHub = s.convHub;

    const first = surfaceWorkerSessionAttachments(
      { db: s.db, convHub },
      { sessionIds: ['sess-worker-1'], teamId: s.team.id, projectId: null, threadId },
    );
    expect(first.deliverables).toHaveLength(1);
    expect(first.latestCreatedAt).toBeTypeOf('number');
    expect(published).toEqual([`${threadId}:worker-attach-att-worker-1`]);
    const stored = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'worker-attach-att-worker-1'))
      .get();
    expect(stored?.content).toContain('summary v1  final.txt');
    const second = surfaceWorkerDeliverables(
      { db: s.db, convHub },
      {
        sessionId: 'sess-worker-1',
        record: { id: 'todo-1', teamId: s.team.id, projectId: null } as never,
        threadId,
      },
    );
    expect(second).toHaveLength(1);
    expect(published).toHaveLength(1);
  });

  test('parkOarWorkerTodoForQuestion transitions running todo to needs_input and ignores unlinked todos', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const threadId = 'thread-park-question';
    seedThread(s, threadId);
    const deps = {
      db: s.db,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      convHub: s.convHub,
    };
    expect(
      parkOarWorkerTodoForQuestion(deps, { id: 'missing-session', teamId: s.team.id }),
    ).toBeNull();
    const now = Date.now();
    const project = ensureResearchProject(s.db, s.team.id);
    s.db
      .insert(session)
      .values({
        id: 'sess-park-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'active',
        epochCursors: {},
        parentChiefThreadId: threadId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-park-1',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Task needing input',
        spec: '',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'sess-park-1',
      })
      .run();
    expect(
      parkOarWorkerTodoForQuestion(deps, {
        id: 'sess-park-1',
        teamId: s.team.id,
        parentChiefThreadId: threadId,
      })?.phase,
    ).toBe('needs_input');
    expect(
      parkOarWorkerTodoForQuestion(deps, { id: 'sess-park-1', teamId: 'other-team' }),
    ).toBeNull();
  });
});
