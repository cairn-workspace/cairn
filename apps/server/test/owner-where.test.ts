import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { teamUserWhere } from '../src/db/owner-where.js';
import { agentMemory, artifactNote, composerDraft, team, user } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, type TestServer } from './helpers.js';
import { listStoredMemoryEntries } from './memory-corrections-harness.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

describe('ownerWhere consolidation and distinct contracts (#6112)', () => {
  test('teamUserWhere isolates artifactNote rows by (teamId, userId)', () => {
    server = bootServer();
    const now = nowMs();
    const otherUserId = newRecordId();
    const otherTeamId = newRecordId();
    server.db.insert(user).values({ id: otherUserId, displayName: 'Other' }).run();
    server.db.insert(team).values({ id: otherTeamId, name: 'Other Team', createdAt: now }).run();

    const n1 = newRecordId();
    const n2 = newRecordId();
    const n3 = newRecordId();
    const baseNote = {
      scopeKey: 'task:1',
      fileName: 'index.html',
      n: 1,
      anchor: { kind: 'point' as const, x: 10, y: 20 },
      body: 'note',
      token: '[attachment:a.png]',
      route: { kind: 'composer' as const },
      createdAt: now,
    };
    server.db
      .insert(artifactNote)
      .values([
        {
          ...baseNote,
          id: n1,
          teamId: server.team.id,
          userId: server.user.id,
          attachmentKey: `${server.team.id}/a.png`,
        },
        {
          ...baseNote,
          id: n2,
          teamId: server.team.id,
          userId: otherUserId,
          attachmentKey: `${server.team.id}/b.png`,
        },
        {
          ...baseNote,
          id: n3,
          teamId: otherTeamId,
          userId: server.user.id,
          attachmentKey: `${otherTeamId}/c.png`,
        },
      ])
      .run();

    const rows = server.db
      .select({ id: artifactNote.id })
      .from(artifactNote)
      .where(teamUserWhere(artifactNote, { teamId: server.team.id, userId: server.user.id }))
      .all();
    expect(rows.map((r) => r.id)).toEqual([n1]);
  });

  test('teamUserWhere composes with scope predicate for composerDraft', () => {
    server = bootServer();
    const now = nowMs();
    const d1 = newRecordId();
    const d2 = newRecordId();
    server.db
      .insert(composerDraft)
      .values([
        {
          id: d1,
          teamId: server.team.id,
          userId: server.user.id,
          scope: 'chief',
          content: 'hello chief',
          updatedAt: now,
        },
        {
          id: d2,
          teamId: server.team.id,
          userId: server.user.id,
          scope: 'todo:abc',
          content: 'hello todo',
          updatedAt: now,
        },
      ])
      .run();

    const rows = server.db
      .select({ id: composerDraft.id })
      .from(composerDraft)
      .where(
        and(
          teamUserWhere(composerDraft, { teamId: server.team.id, userId: server.user.id }),
          eq(composerDraft.scope, 'chief'),
        ),
      )
      .all();
    expect(rows.map((r) => r.id)).toEqual([d1]);
  });

  test('agentMemory keeps its distinct teamScoped vs agent-scoped ownership contract', () => {
    server = bootServer();
    const now = nowMs();
    const teamSharedId = newRecordId();
    const adoptedDupId = newRecordId();
    const independentId = newRecordId();
    server.db
      .insert(agentMemory)
      .values([
        {
          id: teamSharedId,
          teamId: server.team.id,
          agentId: 'agent-a',
          layer: 'core',
          title: 'Shared',
          content: 'shared memory',
          independent: false,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: adoptedDupId,
          teamId: server.team.id,
          agentId: 'agent-b',
          layer: 'core',
          title: 'Adopted',
          content: 'adopted duplicate',
          adoptedFrom: teamSharedId,
          independent: false,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: independentId,
          teamId: server.team.id,
          agentId: 'agent-b',
          layer: 'core',
          title: 'Independent',
          content: 'independent memory',
          independent: true,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const teamRows = listStoredMemoryEntries(server.db, {
      teamId: server.team.id,
      agentId: 'agent-b',
      teamScoped: true,
    });
    expect(teamRows.map((r) => r.id)).toEqual([teamSharedId]);

    const agentRows = listStoredMemoryEntries(server.db, {
      teamId: server.team.id,
      agentId: 'agent-b',
      teamScoped: false,
    });
    expect(agentRows.map((r) => r.id).sort()).toEqual([adoptedDupId, independentId].sort());
  });
});
