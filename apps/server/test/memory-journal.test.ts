import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamRecord } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import type { Db } from '../src/db/client.js';
import { project, session, team, todo } from '../src/db/schema.js';
import { readMemoryDocument } from '../src/memory/memory-files.js';
import {
  appendWorkerCloseJournal,
  type WorkerCloseJournalDeps,
} from '../src/memory/memory-journal.js';
import { openMemoryDb } from './test-db.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function setupEnv() {
  const db = openMemoryDb();
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-journal-'));
  tempDirs.push(dataDir);
  const now = Date.UTC(2026, 5, 15, 10, 30, 0);

  db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: now }).run();
  db.insert(project).values({ id: 'proj-1', name: 'Project 1', teamId: 'team-1' }).run();

  return { db, dataDir, now };
}

function insertSession(
  db: Db,
  id: string,
  opts: {
    kind?: 'coordinator' | 'worker' | 'helper';
    status?: 'active' | 'completed' | 'failed' | 'disposed';
    closedAt?: number | null;
  } = {},
) {
  const now = Date.UTC(2026, 5, 15, 10, 30, 0);
  db.insert(session)
    .values({
      id,
      teamId: 'team-1',
      kind: opts.kind ?? 'worker',
      runtime: 'claude',
      status: opts.status ?? 'completed',
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
      closedAt: opts.closedAt === undefined ? now : opts.closedAt,
    })
    .run();
}

function makeRecord(kind: StreamRecord['kind'], payload: Record<string, unknown>): StreamRecord {
  return {
    id: `rec-${Math.random().toString(36).slice(2)}`,
    sessionId: 'sess',
    epoch: 1,
    seq: 1,
    ts: Date.UTC(2026, 5, 15, 10, 30, 0),
    kind,
    payload,
  } as unknown as StreamRecord;
}

function makeStore(
  records: StreamRecord[],
  opts: { useReadFallback?: boolean; projectId?: string | null } = {},
): WorkerCloseJournalDeps['store'] {
  const read = async () => ({ records, nextCursor: null, hasMore: false });
  const readAll = opts.useReadFallback
    ? (undefined as unknown as WorkerCloseJournalDeps['store']['readAll'])
    : () => records;
  const readSessionMetadata = () =>
    opts.projectId === undefined
      ? null
      : ({ projectId: opts.projectId } as ReturnType<
          WorkerCloseJournalDeps['store']['readSessionMetadata']
        >);
  return {
    read: read as unknown as WorkerCloseJournalDeps['store']['read'],
    readAll,
    readSessionMetadata,
  };
}

describe('appendWorkerCloseJournal', () => {
  test('rejects unknown, non-worker, and open sessions', async () => {
    const { db, dataDir } = setupEnv();
    insertSession(db, 'coord-1', { kind: 'coordinator', status: 'completed' });
    insertSession(db, 'worker-open', { kind: 'worker', status: 'active' });

    const store = makeStore([]);
    await expect(appendWorkerCloseJournal({ db, dataDir, store }, 'missing')).rejects.toThrow(
      'unknown OAR session missing',
    );
    await expect(appendWorkerCloseJournal({ db, dataDir, store }, 'coord-1')).rejects.toThrow(
      'worker session coord-1 is not closed',
    );
    await expect(appendWorkerCloseJournal({ db, dataDir, store }, 'worker-open')).rejects.toThrow(
      'worker session worker-open is not closed',
    );
  });

  test('appends completed worker report, filters non-assistant payloads, and deduplicates repeat calls', async () => {
    const { db, dataDir, now } = setupEnv();
    insertSession(db, 'w-done', { status: 'completed' });
    db.insert(todo)
      .values({
        id: 'todo-1',
        teamId: 'team-1',
        projectId: 'proj-1',
        title: 'Ship\nfix',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'w-done',
      })
      .run();

    const store = makeStore([
      makeRecord('user', { text: 'ignored user prompt' }),
      makeRecord('assistant', { text: 123 }),
      makeRecord('assistant', { text: 'All checks passed.' }),
    ]);

    const first = await appendWorkerCloseJournal({ db, dataDir, store }, 'w-done');
    expect(first).toMatchObject({
      path: 'journal/2026-06.md',
      appended: true,
      duplicate: false,
    });

    const doc = readMemoryDocument(dataDir, { teamId: 'team-1', projectId: 'proj-1' }, first.path);
    expect(doc?.content).toContain('<!-- cairn:worker-close sessionId=w-done -->');
    expect(doc?.content).toContain('- task: todo-1 Ship fix');
    expect(doc?.content).toContain('- project: proj-1');
    expect(doc?.content).toContain('- status: completed');
    expect(doc?.content).toContain('- report:\n\nAll checks passed.');
    expect(doc?.content).not.toContain('ignored user prompt');
    expect(doc?.content).not.toContain('123');

    const second = await appendWorkerCloseJournal({ db, dataDir, store }, 'w-done');
    expect(second).toEqual({
      path: 'journal/2026-06.md',
      version: first.version,
      appended: false,
      duplicate: true,
    });
  });

  test('supports disposed unlinked workers via read fallback and omits empty report section', async () => {
    const { db, dataDir } = setupEnv();
    insertSession(db, 'w-disposed', { status: 'disposed' });

    const store = makeStore([makeRecord('user', { text: 'only user' })], {
      useReadFallback: true,
      projectId: null,
    });

    const res = await appendWorkerCloseJournal({ db, dataDir, store }, 'w-disposed');
    expect(res.appended).toBe(true);
    expect(res.duplicate).toBe(false);

    const doc = readMemoryDocument(dataDir, { teamId: 'team-1', projectId: null }, res.path);
    expect(doc?.content).toContain('- task: unlinked');
    expect(doc?.content).toContain('- project: team');
    expect(doc?.content).toContain('- status: disposed');
    expect(doc?.content).not.toContain('- report:');
  });

  test('extracts failed worker report from last error reason, event, or assistant fallback', async () => {
    const { db, dataDir } = setupEnv();
    insertSession(db, 'w-fail-reason', { status: 'failed' });
    insertSession(db, 'w-fail-event', { status: 'failed' });
    insertSession(db, 'w-fail-fallback', { status: 'failed' });

    const r1 = await appendWorkerCloseJournal(
      {
        db,
        dataDir,
        store: makeStore([
          makeRecord('assistant', { text: 'assistant note' }),
          makeRecord('error', { reason: 'earlier error' }),
          makeRecord('error', { reason: '  disk full  ', event: 'oom' }),
        ]),
      },
      'w-fail-reason',
    );
    const r2 = await appendWorkerCloseJournal(
      {
        db,
        dataDir,
        store: makeStore([
          makeRecord('assistant', { text: 'assistant note' }),
          makeRecord('error', { reason: 42, event: '  timeout_err  ' }),
        ]),
      },
      'w-fail-event',
    );
    const r3 = await appendWorkerCloseJournal(
      {
        db,
        dataDir,
        store: makeStore([makeRecord('assistant', { text: 'fallback assistant output' })]),
      },
      'w-fail-fallback',
    );

    const doc = readMemoryDocument(dataDir, { teamId: 'team-1', projectId: null }, r1.path);
    expect(r2.appended).toBe(true);
    expect(r3.appended).toBe(true);
    expect(doc?.content).toContain('- report:\n\ndisk full');
    expect(doc?.content).toContain('- report:\n\ntimeout_err');
    expect(doc?.content).toContain('- report:\n\nfallback assistant output');
    expect(doc?.content).not.toContain('earlier error');
  });

  test('preserves exact 2048-byte reports and truncates oversized multi-byte UTF-8 without splitting characters', async () => {
    const { db, dataDir } = setupEnv();
    insertSession(db, 'w-exact', { status: 'completed' });
    insertSession(db, 'w-utf8', { status: 'completed' });

    const exact = 'a'.repeat(2048);
    const rExact = await appendWorkerCloseJournal(
      {
        db,
        dataDir,
        store: makeStore([makeRecord('assistant', { text: exact })]),
      },
      'w-exact',
    );
    const docExact = readMemoryDocument(
      dataDir,
      { teamId: 'team-1', projectId: null },
      rExact.path,
    );
    expect(docExact?.content).toContain(`- report:\n\n${exact}`);
    expect(docExact?.content).not.toContain('…a');

    const utf8Long = `HEAD${'汉'.repeat(800)}`;
    await appendWorkerCloseJournal(
      {
        db,
        dataDir,
        store: makeStore([makeRecord('assistant', { text: utf8Long })]),
      },
      'w-utf8',
    );
    const docAfter = readMemoryDocument(
      dataDir,
      { teamId: 'team-1', projectId: null },
      rExact.path,
    );
    const markerIdx = docAfter?.content.indexOf('sessionId=w-utf8') ?? -1;
    expect(markerIdx).toBeGreaterThan(-1);
    const section = (docAfter?.content ?? '').slice(markerIdx);
    const reportPart = section.split('- report:\n\n')[1]?.trim() ?? '';
    expect(reportPart.startsWith('…')).toBe(true);
    expect(reportPart.includes('\uFFFD')).toBe(false);
    expect(Buffer.byteLength(reportPart, 'utf8')).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(reportPart, 'utf8')).toBeGreaterThan(2040);
  });
});
