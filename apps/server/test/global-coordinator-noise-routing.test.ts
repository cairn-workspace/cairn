import { ACCOUNT_SWITCHED_KIND, QUOTA_EXHAUSTED_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { emitConfirmedAccountSwitchNotice } from '../src/accounts/providers/automatic-account-switch-notice.js';
import { applyOarQuotaWait } from '../src/accounts/providers/quota-wait.js';
import { chiefMessage, chiefThread, machine, project, session, todo } from '../src/db/schema.js';
import { sweepOfflineRunners } from '../src/machines/runner-offline.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { bootServer } from './helpers.js';

const NOW = 1_767_000_000_000;
const HOUR = 60 * 60_000;
const OFFLINE_SWEEP_DELAY_MS = 2 * 60_000;
const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function seedMachine(s: ReturnType<typeof bootServer>, id = 'm1', name = 'MacBook') {
  const row = {
    id,
    teamId: s.team.id,
    name,
    online: true,
    lastSeenAt: NOW,
    capabilities: {
      mcpServers: [],
      skills: [],
      accounts: {
        claude: {
          activeAccountId: 'acct-1',
          accounts: [
            { id: 'acct-1', label: 'xmon267', state: 'signed-in' as const, paused: false },
            { id: 'acct-2', label: 'xmon345', state: 'signed-in' as const, paused: false },
          ],
        },
      },
    },
  };
  s.db.insert(machine).values(row).run();
  return s.db.select().from(machine).where(eq(machine.id, id)).get()!;
}

describe('global coordinator noise isolation (#8603)', () => {
  test('routine automatic account switch emits deduplicated realtime event and never writes to Global Coordinator chat', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const m = seedMachine(s);
    const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const globalThread = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chief);
    const events: Array<Record<string, unknown>> = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: (ev: unknown) => {
          events.push(ev as Record<string, unknown>);
        },
      } as never),
    );

    const notice = {
      teamId: s.team.id,
      machineId: m.id,
      machineName: m.name,
      vendor: 'claude' as const,
      fromAccountId: 'acct-1',
      fromLabel: 'xmon267',
      toAccountId: 'acct-2',
      toLabel: 'xmon345',
      movedSessionIds: ['sess-1'],
      machineRow: m,
      nextAccount: m.capabilities!.accounts!.claude!.accounts[1]!,
    };

    emitConfirmedAccountSwitchNotice(s.ctx, notice);
    emitConfirmedAccountSwitchNotice(s.ctx, notice);
    emitConfirmedAccountSwitchNotice(s.ctx, notice);

    const switchEvents = events.filter(
      (ev) => ev.type === 'account_switch' && ev.state === 'switched' && ev.automatic === true,
    );
    expect(switchEvents).toHaveLength(1);

    const globalMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, globalThread.id))
      .all()
      .filter((row) => String(row.content).includes(ACCOUNT_SWITCHED_KIND));
    expect(globalMessages).toHaveLength(0);
  });

  test('runner offline and back online parks workers without persisting notices into Global Coordinator chat', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const m = seedMachine(s, 'm-off', 'Mac');
    const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const globalThread = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chief);

    s.db.insert(project).values({ id: 'p-off', teamId: s.team.id, name: 'cairn' }).run();
    s.db
      .insert(session)
      .values({
        id: 'sess-off',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: m.id,
        projectId: 'p-off',
        epochCursors: {},
        createdAt: NOW - HOUR,
        updatedAt: NOW - HOUR,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 't-off',
        teamId: s.team.id,
        projectId: 'p-off',
        title: 'Task #49',
        seqNum: 49,
        latestBuildId: 'sess-off',
        phase: 'building',
        phaseAt: NOW - HOUR,
      })
      .run();

    s.db.update(machine).set({ online: false, lastSeenAt: NOW }).where(eq(machine.id, m.id)).run();
    const deps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };
    sweepOfflineRunners(deps, NOW + OFFLINE_SWEEP_DELAY_MS + 1_000);

    const parked = s.db.select().from(session).where(eq(session.id, 'sess-off')).get();
    expect(parked?.status).toBe('parked_offline');

    s.db
      .update(machine)
      .set({ online: true, lastSeenAt: NOW + OFFLINE_SWEEP_DELAY_MS + 2_000 })
      .where(eq(machine.id, m.id))
      .run();
    sweepOfflineRunners(deps, NOW + OFFLINE_SWEEP_DELAY_MS + 3_000);

    const runnerNotices = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, globalThread.id))
      .all()
      .filter((row) => row.id.startsWith('runner-offline-'));
    expect(runnerNotices).toHaveLength(0);
  });

  test('project-scoped quota_exhausted and oar_quota_wait route strictly to owning project thread, never Global Coordinator', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const m = seedMachine(s, 'm-quota', 'Mac');
    const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const globalThread = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chief);

    s.db.insert(project).values({ id: 'p-proj', teamId: s.team.id, name: 'alpha' }).run();
    s.db
      .insert(session)
      .values({
        id: 'sess-proj',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: m.id,
        projectId: 'p-proj',
        epochCursors: {},
        createdAt: NOW - HOUR,
        updatedAt: NOW - HOUR,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 't-proj',
        teamId: s.team.id,
        projectId: 'p-proj',
        title: 'Alpha task',
        seqNum: 1,
        latestBuildId: 'sess-proj',
        phase: 'building',
        phaseAt: NOW - HOUR,
      })
      .run();

    applyOarQuotaWait(
      { db: s.db, hub: s.hub, user: s.user },
      {
        sessionId: 'sess-proj',
        teamId: s.team.id,
        resetsAt: NOW + 2 * HOUR,
        block: { kind: 'quota', providerId: 'claude', reason: 'rate_limit' },
      },
    );

    const globalMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, globalThread.id))
      .all();
    expect(globalMessages.filter((r) => r.id.startsWith('oar-quota-wait-'))).toHaveLength(0);
    expect(
      globalMessages.filter((r) => String(r.content).includes(QUOTA_EXHAUSTED_KIND)),
    ).toHaveLength(0);

    const projectThread = s.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.projectId, 'p-proj'))
      .get();
    expect(projectThread).toBeDefined();
    expect(projectThread?.id).not.toBe(globalThread.id);

    const projectMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, projectThread!.id))
      .all();
    expect(projectMessages.some((r) => r.id === 'oar-quota-wait-sess-proj')).toBe(true);
    expect(projectMessages.some((r) => String(r.content).includes(QUOTA_EXHAUSTED_KIND))).toBe(
      true,
    );
  });
});
