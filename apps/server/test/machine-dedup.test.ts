import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, skillState, todo } from '../src/db/schema.js';
import {
  hostKeyHeldByOther,
  mergeMachineRowInTx,
  notifyRetiredMachines,
  retireHostnameDuplicatesInTx,
} from '../src/services/machines/machine-dedup.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, postProject } from './helpers.js';

describe('machine-dedup', () => {
  test('hostKeyHeldByOther returns true only when another machine in the team holds the key', () => {
    const srv = bootServer();
    try {
      const m1 = insertMachine(srv, { name: 'alpha' });
      const m2 = insertMachine(srv, { name: 'beta' });
      srv.db.update(machine).set({ hostKey: 'hk-shared' }).where(eq(machine.id, m1)).run();

      expect(hostKeyHeldByOther(srv.db, srv.team.id, 'hk-shared', m2)).toBe(true);
      expect(hostKeyHeldByOther(srv.db, srv.team.id, 'hk-shared', m1)).toBe(false);
      expect(hostKeyHeldByOther(srv.db, srv.team.id, 'hk-missing', m2)).toBe(false);
    } finally {
      srv.dispose();
    }
  });

  test('notifyRetiredMachines publishes offline machine_presence events', () => {
    const srv = bootServer();
    try {
      const m1 = insertMachine(srv, { name: 'retired-node' });
      const events: unknown[] = [];
      const unsubscribe = srv.hub.subscribe(srv.team.id, {
        send: async (event) => {
          events.push(event);
        },
      });
      notifyRetiredMachines({ hub: srv.hub, machineHub: srv.machineHub }, srv.team.id, [m1]);
      unsubscribe();

      expect(events).toEqual([
        expect.objectContaining({
          type: 'machine_presence',
          machineId: m1,
          online: false,
          facets: ['online'],
        }),
      ]);
    } finally {
      srv.dispose();
    }
  });

  test('mergeMachineRowInTx rejects cross-team merges and reassigns route overrides and skillState', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app);
      const targetId = insertMachine(srv, { name: 'target-box' });
      const dupId = insertMachine(srv, { name: 'dup-box' });
      const otherId = insertMachine(srv, { name: 'other-box' });

      expect(() =>
        mergeMachineRowInTx(
          srv.db,
          { id: targetId, teamId: srv.team.id },
          { id: dupId, teamId: 'team-other' },
        ),
      ).toThrow('cannot merge machines across teams');

      const dupTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Pinned to dup',
        spec: 'dup',
        createdBy: null,
        ownerId: null,
      });
      const otherTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Pinned to other',
        spec: 'other',
        createdBy: null,
        ownerId: null,
      });
      srv.db
        .update(todo)
        .set({ routeOverride: { machineId: dupId } })
        .where(eq(todo.id, dupTodo.id))
        .run();
      srv.db
        .update(todo)
        .set({ routeOverride: { machineId: otherId } })
        .where(eq(todo.id, otherTodo.id))
        .run();

      srv.db
        .insert(skillState)
        .values({
          skillId: 'skill-dedup-test',
          enabled: true,
          machineIds: [dupId, otherId],
          trackedSince: Date.now(),
        })
        .run();

      mergeMachineRowInTx(
        srv.db,
        { id: targetId, teamId: srv.team.id },
        { id: dupId, teamId: srv.team.id },
      );

      expect(srv.db.select().from(machine).where(eq(machine.id, dupId)).get()).toBeUndefined();
      const updatedDupTodo = srv.db.select().from(todo).where(eq(todo.id, dupTodo.id)).get();
      expect(updatedDupTodo?.routeOverride?.machineId).toBe(targetId);
      const untouchedTodo = srv.db.select().from(todo).where(eq(todo.id, otherTodo.id)).get();
      expect(untouchedTodo?.routeOverride?.machineId).toBe(otherId);
      const updatedSkill = srv.db
        .select()
        .from(skillState)
        .where(eq(skillState.skillId, 'skill-dedup-test'))
        .get();
      expect(updatedSkill?.machineIds).toEqual([targetId, otherId]);
    } finally {
      srv.dispose();
    }
  });

  test('retireHostnameDuplicatesInTx filters blank names, online/connected rows, hostKey approval, and hostname matches', () => {
    const srv = bootServer();
    try {
      const blankId = insertMachine(srv, { name: '   ' });
      const blankRow = srv.db.select().from(machine).where(eq(machine.id, blankId)).get();
      if (!blankRow) throw new Error('missing blank row');
      expect(
        retireHostnameDuplicatesInTx({ db: srv.db, machineHub: srv.machineHub }, blankRow, {
          hostKeys: [],
          ownerApproved: true,
        }),
      ).toEqual([]);

      const targetId = insertMachine(srv, { name: 'studio.local' });
      const onlineDupId = insertMachine(srv, { name: 'online-dup' });
      const connectedDupId = insertMachine(srv, { name: 'connected-dup' });
      const keyedDupId = insertMachine(srv, { name: 'keyed-dup' });
      const capHostDupId = insertMachine(srv, { name: 'alias-node' });
      const unrelatedId = insertMachine(srv, { name: 'other-host' });

      srv.db
        .update(machine)
        .set({ name: 'studio', online: true })
        .where(eq(machine.id, onlineDupId))
        .run();
      srv.db
        .update(machine)
        .set({ name: 'studio', online: false })
        .where(eq(machine.id, connectedDupId))
        .run();
      const releaseConn = srv.machineHub.subscribeMachine(srv.team.id, connectedDupId, () => {});
      srv.db
        .update(machine)
        .set({ name: 'studio', online: false, hostKey: 'hk-existing' })
        .where(eq(machine.id, keyedDupId))
        .run();
      srv.db
        .update(machine)
        .set({
          online: false,
          capabilities: { hostname: 'STUDIO.local', mcpServers: [], skills: [] },
        })
        .where(eq(machine.id, capHostDupId))
        .run();
      srv.db.update(machine).set({ online: false }).where(eq(machine.id, unrelatedId)).run();

      const targetRow = srv.db.select().from(machine).where(eq(machine.id, targetId)).get();
      if (!targetRow) throw new Error('missing target row');

      const firstPass = retireHostnameDuplicatesInTx(
        { db: srv.db, machineHub: srv.machineHub },
        targetRow,
        { hostKeys: [], ownerApproved: false },
      );
      expect(firstPass).toEqual([capHostDupId]);

      const secondPass = retireHostnameDuplicatesInTx(
        { db: srv.db, machineHub: srv.machineHub },
        targetRow,
        { hostKeys: [], ownerApproved: true },
      );
      expect(secondPass).toEqual([keyedDupId]);

      releaseConn();
      expect(
        srv.db.select().from(machine).where(eq(machine.id, onlineDupId)).get()?.retiredAt,
      ).toBeNull();
      expect(
        srv.db.select().from(machine).where(eq(machine.id, connectedDupId)).get()?.retiredAt,
      ).toBeNull();
      expect(
        srv.db.select().from(machine).where(eq(machine.id, unrelatedId)).get()?.retiredAt,
      ).toBeNull();
    } finally {
      srv.dispose();
    }
  });
});
