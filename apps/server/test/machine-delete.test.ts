import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  machine,
  mcpConnector,
  oarSessionFollowup,
  routingRule,
  session,
  skillState,
  team,
} from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

describe('DELETE /api/machines/:id', () => {
  test('deletes a machine with historical sessions, pending follow-ups, routing rules, and machineIds references atomically', async () => {
    const s = bootServer();
    const now = Date.now();

    s.db
      .insert(machine)
      .values([
        {
          id: 'mach-del',
          teamId: s.team.id,
          name: 'Old Runner',
          tokenHash: 'hash-del',
          online: false,
          lastSeenAt: now - 60_000,
        },
        {
          id: 'mach-keep',
          teamId: s.team.id,
          name: 'Active Runner',
          tokenHash: 'hash-keep',
          online: true,
          lastSeenAt: now,
        },
      ])
      .run();

    s.db.update(team).set({ defaultMachineId: 'mach-del' }).where(eq(team.id, s.team.id)).run();

    s.db
      .insert(session)
      .values({
        id: 'sess-on-del',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId: 'mach-del',
        status: 'completed',
        epochCursors: {},
        createdAt: now - 10_000,
        updatedAt: now - 5_000,
      })
      .run();

    s.db
      .insert(oarSessionFollowup)
      .values([
        {
          id: 'fu-queued',
          sessionId: 'sess-on-del',
          teamId: s.team.id,
          machineId: 'mach-del',
          clientMessageId: 'cm-1',
          text: 'queued followup',
          state: 'queued_offline',
          createdAt: now - 2_000,
          updatedAt: now - 2_000,
        },
        {
          id: 'fu-delivered',
          sessionId: 'sess-on-del',
          teamId: s.team.id,
          machineId: 'mach-del',
          clientMessageId: 'cm-2',
          text: 'delivered followup',
          state: 'delivered',
          createdAt: now - 3_000,
          updatedAt: now - 3_000,
        },
      ])
      .run();

    s.db
      .insert(routingRule)
      .values({
        id: 'rr-1',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        machineId: 'mach-del',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    s.db
      .insert(mcpConnector)
      .values([
        {
          id: 'mcp-only-del',
          teamId: s.team.id,
          slug: 'only-del',
          label: 'Only Del',
          transport: 'stdio',
          command: 'npx',
          args: ['only-del-mcp'],
          authKind: 'none',
          headerNames: [],
          status: 'error',
          statusReason: 'command not found: npx',
          machineAvailability: {
            'mach-del': { available: false, reason: 'command not found: npx', checkedAt: now },
          },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'mcp-both',
          teamId: s.team.id,
          slug: 'both',
          label: 'Both',
          transport: 'stdio',
          command: 'npx',
          args: ['both-mcp'],
          authKind: 'none',
          headerNames: [],
          status: 'error',
          statusReason: 'command not found: npx',
          machineAvailability: {
            'mach-del': { available: false, reason: 'command not found: npx', checkedAt: now },
            'mach-keep': { available: true, reason: null, checkedAt: now },
          },
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    s.db
      .insert(skillState)
      .values([
        {
          skillId: 'skill-only-del',
          trackedSince: now,
          enabled: true,
          machineIds: ['mach-del'],
        },
        {
          skillId: 'skill-both',
          trackedSince: now,
          enabled: true,
          machineIds: ['mach-del', 'mach-keep'],
        },
      ])
      .run();

    const res = await req(s.app, 'DELETE', '/api/machines/mach-del');
    expect(res.status).toBe(204);

    expect(s.db.select().from(machine).where(eq(machine.id, 'mach-del')).get()).toBeUndefined();
    expect(s.db.select().from(team).where(eq(team.id, s.team.id)).get()?.defaultMachineId).toBe(
      'mach-keep',
    );
    expect(s.db.select().from(session).where(eq(session.id, 'sess-on-del')).get()?.machineId).toBe(
      null,
    );
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.id, 'fu-queued')).get(),
    ).toBeUndefined();
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.id, 'fu-delivered')).get()
        ?.state,
    ).toBe('delivered');
    expect(s.db.select().from(routingRule).where(eq(routingRule.id, 'rr-1')).get()?.machineId).toBe(
      null,
    );
    expect(
      s.db.select().from(mcpConnector).where(eq(mcpConnector.id, 'mcp-only-del')).get(),
    ).toMatchObject({ machineAvailability: {}, status: 'unchecked', statusReason: null });
    expect(
      s.db.select().from(mcpConnector).where(eq(mcpConnector.id, 'mcp-both')).get(),
    ).toMatchObject({
      machineAvailability: { 'mach-keep': { available: true, reason: null, checkedAt: now } },
      status: 'connected',
      statusReason: null,
    });
    expect(
      s.db.select().from(skillState).where(eq(skillState.skillId, 'skill-only-del')).get()
        ?.machineIds,
    ).toBe(null);
    expect(
      s.db.select().from(skillState).where(eq(skillState.skillId, 'skill-both')).get()?.machineIds,
    ).toEqual(['mach-keep']);

    s.dispose();
  });

  test('returns 404 for unknown machine and clears defaultMachineId to null when deleting the last machine', async () => {
    const s = bootServer();
    const now = Date.now();

    const missing = await req(s.app, 'DELETE', '/api/machines/mach-does-not-exist');
    expect(missing.status).toBe(404);

    s.db
      .insert(machine)
      .values({
        id: 'mach-solo',
        teamId: s.team.id,
        name: 'Solo Runner',
        tokenHash: 'hash-solo',
        online: false,
        lastSeenAt: now,
      })
      .run();
    s.db.update(team).set({ defaultMachineId: 'mach-solo' }).where(eq(team.id, s.team.id)).run();

    const res = await req(s.app, 'DELETE', '/api/machines/mach-solo');
    expect(res.status).toBe(204);
    expect(s.db.select().from(team).where(eq(team.id, s.team.id)).get()?.defaultMachineId).toBe(
      null,
    );

    s.dispose();
  });
});
