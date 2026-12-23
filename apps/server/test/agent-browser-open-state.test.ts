import { createHash } from 'node:crypto';
import { chiefIdFormat } from '@cairn/shared';
import {
  agentBrowserSessionOfScreen,
  workerBrowserScopeKey,
} from '@cairn/shared/agent-browser-session';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { computer, session } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { markPresence } from '../src/services/machines/machines.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s?.dispose());

const sessionOf = (chiefId: string) =>
  `cairn-${createHash('sha1').update(`chief:${chiefId}`).digest('hex').slice(0, 10)}`;

function seedBrowserComputer(
  db: TestServer['db'],
  teamId: string,
  chiefId: string,
  machineId: string,
) {
  const now = nowMs();
  const scopeKey = `browser:${chiefId}`;
  const existing = db.select().from(computer).where(eq(computer.scopeKey, scopeKey)).get();
  if (existing === undefined) {
    db.insert(computer)
      .values({
        id: newRecordId(),
        teamId,
        scopeKey,
        machineId,
        kind: 'browser',
        providerRef: 'agent-browser',
        state: 'running',
        runningSince: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return;
  }
  db.update(computer)
    .set({ state: 'running', runningSince: now, updatedAt: now })
    .where(eq(computer.id, existing.id))
    .run();
}

function setup() {
  s = bootServer();
  const machineId = insertMachine(s, {
    name: 'mini',
    capabilities: { mcpServers: [], skills: [] },
  });
  const chiefId = chiefIdFormat(s.user.id, s.team.id);
  seedBrowserComputer(s.db, s.team.id, chiefId, machineId);
  const events: string[] = [];
  s.hub.subscribe(s.team.id, {
    send: async (payload) => {
      events.push((payload as { type: string }).type);
    },
  });
  const presence = (openBrowsers?: string[]) =>
    markPresence(
      {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        machineHub: s.machineHub,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      machineId,
      { capabilities: { mcpServers: [], skills: [], ...(openBrowsers ? { openBrowsers } : {}) } },
    );
  const browserState = async () => {
    const res = await req(s.app, 'GET', '/api/computers');
    const body = (await res.json()) as { computers: { kind: string; state: string }[] };
    return body.computers.find((c) => c.kind === 'browser')?.state;
  };
  return { machineId, chiefId, events, presence, browserState };
}

describe('the Coordinator browser follows the sessions its runner has open', () => {
  test('a browser its runner no longer has open stops, and starts again once the runner lists it', async () => {
    const { chiefId, events, presence, browserState } = setup();
    expect(await browserState()).toBe('running');

    presence([]);
    expect(await browserState()).toBe('stopped');
    expect(events).toContain('computer.state');

    events.length = 0;
    presence([sessionOf(chiefId)]);
    expect(await browserState()).toBe('running');
    expect(events).toContain('computer.state');
  });

  test('a runner that does not report its open browsers leaves them as they are', async () => {
    const { presence, browserState } = setup();
    presence(undefined);
    expect(await browserState()).toBe('running');
  });

  test('using a stopped browser again opens it at once', async () => {
    const { machineId, chiefId, presence, browserState } = setup();
    presence([]);
    expect(await browserState()).toBe('stopped');
    seedBrowserComputer(s.db, s.team.id, chiefId, machineId);
    expect(await browserState()).toBe('running');
  });

  test('a browser a task opened appears for its machine and leaves when it closes', async () => {
    const { machineId, presence } = setup();
    s.db.delete(computer).run();
    const now = nowMs();
    s.db
      .insert(session)
      .values({
        id: 'task-session',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const name = agentBrowserSessionOfScreen(workerBrowserScopeKey('task-session'));
    const states = () =>
      s.db
        .select()
        .from(computer)
        .all()
        .map((row) => [row.scopeKey, row.state]);
    presence([name, 'cairn-0123456789']);
    expect(states()).toEqual([['browser:worker-task-session', 'running']]);
    presence([name]);
    expect(states()).toHaveLength(1);
    presence([]);
    expect(states()).toEqual([['browser:worker-task-session', 'stopped']]);
  });
});
