import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { computerCall, machine, project, session, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import type { OarSessionStreamMetadata } from '../src/services/oar/oar-stream-store.js';
import {
  backfillLocalProjectMachineIds,
  backfillWorkerSessionProjectIds,
  ensureResearchProject,
  researchProjectId,
} from '../src/services/projects/project-backfill.js';

function createMemoryStore(entries: Record<string, OarSessionStreamMetadata | null>) {
  return {
    readSessionMetadata(sessionId: string): OarSessionStreamMetadata | null {
      return entries[sessionId] ?? null;
    },
  };
}

describe('project-backfill', () => {
  test('backfillLocalProjectMachineIds returns 0 without calling store when idle', () => {
    const { db, close } = openDbWithHandle(':memory:');
    try {
      let called = false;
      const count = backfillLocalProjectMachineIds(db, () => {
        called = true;
        return createMemoryStore({});
      });
      expect(count).toBe(0);
      expect(called).toBe(false);
    } finally {
      close();
    }
  });

  test('backfillLocalProjectMachineIds infers active machines from sessions and calls', () => {
    const { db, close } = openDbWithHandle(':memory:');
    try {
      const now = Date.now();
      db.insert(team)
        .values([
          { id: 'team-a', name: 'Team A', createdAt: now },
          { id: 'team-b', name: 'Team B', createdAt: now },
        ])
        .run();
      db.insert(machine)
        .values([
          { id: 'm-new', teamId: 'team-a', name: 'new' },
          { id: 'm-old', teamId: 'team-a', name: 'old' },
          { id: 'm-call', teamId: 'team-a', name: 'call' },
          { id: 'm-ret', teamId: 'team-a', name: 'ret', retiredAt: now },
        ])
        .run();
      db.insert(project)
        .values([
          { id: 'p-sess', teamId: 'team-a', name: 'S', repoKind: 'local', localPath: '/r/s' },
          { id: 'p-call', teamId: 'team-a', name: 'C', repoKind: 'local', localPath: '/r/c' },
          { id: 'p-unk', teamId: 'team-a', name: 'U', repoKind: 'local', localPath: '/r/u' },
          {
            id: 'p-set',
            teamId: 'team-a',
            name: 'Set',
            repoKind: 'local',
            localPath: '/r/s',
            localMachineId: 'm-old',
          },
          { id: 'p-other', teamId: 'team-b', name: 'O', repoKind: 'local', localPath: '/r/s' },
        ])
        .run();
      db.insert(session)
        .values([
          {
            id: 's-ret',
            teamId: 'team-a',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-ret',
            createdAt: now,
            updatedAt: now + 3000,
            epochCursors: {},
          },
          {
            id: 's-new',
            teamId: 'team-a',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-new',
            createdAt: now,
            updatedAt: now + 2000,
            epochCursors: {},
          },
          {
            id: 's-old',
            teamId: 'team-a',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-old',
            createdAt: now,
            updatedAt: now + 1000,
            epochCursors: {},
          },
          {
            id: 's-gh',
            teamId: 'team-a',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-new',
            createdAt: now,
            updatedAt: now + 4000,
            epochCursors: {},
          },
        ])
        .run();
      db.insert(computerCall)
        .values([
          {
            id: 'c1',
            teamId: 'team-a',
            stepId: 'st1',
            toolCallId: 'tc1',
            machineId: 'm-ret',
            tool: 'shell',
            replaySafe: false,
            params: {},
            workspace: '/r/c',
            createdAt: now + 5000,
            deadlineAt: now + 60_000,
          },
          {
            id: 'c2',
            teamId: 'team-a',
            stepId: 'st2',
            toolCallId: 'tc2',
            machineId: 'm-call',
            tool: 'shell',
            replaySafe: false,
            params: {},
            workspace: '/r/c',
            createdAt: now + 2000,
            deadlineAt: now + 60_000,
          },
          {
            id: 'c3',
            teamId: 'team-a',
            stepId: 'st3',
            toolCallId: 'tc3',
            machineId: 'm-old',
            tool: 'shell',
            replaySafe: false,
            params: {},
            workspace: '/r/c',
            createdAt: now + 1000,
            deadlineAt: now + 60_000,
          },
        ])
        .run();

      const store = createMemoryStore({
        's-ret': {
          prompt: 'r',
          workspace: { repoKind: 'local', projectId: 'p-sess', localPath: '/r/s' },
        },
        's-new': {
          prompt: 'n',
          workspace: { repoKind: 'local', projectId: 'p-sess', localPath: '/r/s' },
        },
        's-old': {
          prompt: 'o',
          workspace: { repoKind: 'local', projectId: 'p-sess', localPath: '/r/s' },
        },
        's-gh': {
          prompt: 'g',
          workspace: {
            repoKind: 'github',
            projectId: 'p-unk',
            cloneUrl: 'https://github.com/o/r.git',
          },
        },
      });

      expect(backfillLocalProjectMachineIds(db, () => store)).toBe(2);
      const getM = (id: string) =>
        db.select().from(project).where(eq(project.id, id)).get()?.localMachineId;
      expect(getM('p-sess')).toBe('m-new');
      expect(getM('p-call')).toBe('m-call');
      expect(getM('p-unk')).toBeNull();
      expect(getM('p-set')).toBe('m-old');
      expect(getM('p-other')).toBeNull();
      expect(backfillLocalProjectMachineIds(db, store)).toBe(0);
    } finally {
      close();
    }
  });

  test('backfillWorkerSessionProjectIds restores same-team projectIds and skips invalid ones', () => {
    const { db, close } = openDbWithHandle(':memory:');
    try {
      let called = false;
      expect(
        backfillWorkerSessionProjectIds(db, () => {
          called = true;
          return createMemoryStore({});
        }),
      ).toBe(0);
      expect(called).toBe(false);

      const now = Date.now();
      db.insert(team)
        .values([
          { id: 't1', name: 'T1', createdAt: now },
          { id: 't2', name: 'T2', createdAt: now },
        ])
        .run();
      db.insert(project)
        .values([
          { id: 'p1', teamId: 't1', name: 'P1' },
          { id: 'p2', teamId: 't2', name: 'P2' },
        ])
        .run();
      db.insert(session)
        .values([
          {
            id: 'w-ok',
            teamId: 't1',
            kind: 'worker',
            runtime: 'pi',
            createdAt: now,
            updatedAt: now,
            epochCursors: {},
          },
          {
            id: 'w-cross',
            teamId: 't1',
            kind: 'worker',
            runtime: 'pi',
            createdAt: now,
            updatedAt: now,
            epochCursors: {},
          },
          {
            id: 'w-blank',
            teamId: 't1',
            kind: 'worker',
            runtime: 'pi',
            createdAt: now,
            updatedAt: now,
            epochCursors: {},
          },
          {
            id: 'w-chief',
            teamId: 't1',
            kind: 'coordinator',
            runtime: 'pi',
            createdAt: now,
            updatedAt: now,
            epochCursors: {},
          },
        ])
        .run();

      const store = createMemoryStore({
        'w-ok': { prompt: 'ok', projectId: '  p1  ' },
        'w-cross': { prompt: 'x', projectId: 'p2' },
        'w-blank': { prompt: 'b', projectId: '   ' },
        'w-chief': { prompt: 'c', projectId: 'p1' },
      });

      expect(backfillWorkerSessionProjectIds(db, () => store)).toBe(1);
      const getP = (id: string) =>
        db.select().from(session).where(eq(session.id, id)).get()?.projectId;
      expect(getP('w-ok')).toBe('p1');
      expect(getP('w-cross')).toBeNull();
      expect(getP('w-blank')).toBeNull();
      expect(getP('w-chief')).toBeNull();
      expect(backfillWorkerSessionProjectIds(db, store)).toBe(0);
    } finally {
      close();
    }
  });

  test('ensureResearchProject creates idempotently and rejects invalid existing rows', () => {
    const { db, close } = openDbWithHandle(':memory:');
    try {
      const now = Date.now();
      db.insert(team).values({ id: 'tr', name: 'Research', createdAt: now }).run();

      expect(researchProjectId('tr')).toBe('research-tr');
      const first = ensureResearchProject(db, 'tr');
      expect(first.id).toBe('research-tr');
      expect(first.teamId).toBe('tr');
      expect(ensureResearchProject(db, 'tr').id).toBe(first.id);

      db.update(project).set({ archivedAt: now }).where(eq(project.id, first.id)).run();
      expect(() => ensureResearchProject(db, 'tr')).toThrowError(HttpError);
      try {
        ensureResearchProject(db, 'tr');
      } catch (err) {
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(409);
        expect((err as HttpError).message).toContain('research project is unavailable');
      }

      db.update(project)
        .set({ archivedAt: null, repoKind: 'github', githubRepo: 'org/repo' })
        .where(eq(project.id, first.id))
        .run();
      expect(() => ensureResearchProject(db, 'tr')).toThrowError(HttpError);

      db.update(project)
        .set({ repoKind: null, githubRepo: null, localPath: '/tmp/repo' })
        .where(eq(project.id, first.id))
        .run();
      expect(() => ensureResearchProject(db, 'tr')).toThrowError(HttpError);
    } finally {
      close();
    }
  });
});
