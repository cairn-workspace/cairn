import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitReceiptStreamPayload, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, project, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const MODEL = 'gemini-4-hydrogen';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

type AccountState = 'usable' | 'limited';

function antigravity(state: AccountState, installed = true): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    antigravity: { installed, authenticated: installed },
    accounts: {
      antigravity: {
        activeAccountId: `acct-${state}`,
        accounts: [
          state === 'usable'
            ? { id: `acct-${state}`, label: 'Antigravity', state: 'signed-in', paused: false }
            : {
                id: `acct-${state}`,
                label: 'Antigravity',
                state: 'limited',
                paused: false,
                limitedUntil: nowMs() + 2 * HOUR_MS,
              },
        ],
      },
    },
  };
}

interface Rig {
  s: TestServer;
  events: Map<string, Array<Record<string, unknown>>>;
  addRunner: (
    name: string,
    capabilities: MachineCapabilities,
    opts?: { online?: boolean; kind?: 'local' | 'remote' },
  ) => string;
}

function rig(): Rig {
  const s = bootServer({ authToken: null });
  disposables.push(() => s.dispose());
  const events = new Map<string, Array<Record<string, unknown>>>();
  const addRunner: Rig['addRunner'] = (name, capabilities, opts = {}) => {
    const id = insertMachine(s, { name, kind: opts.kind ?? 'remote', capabilities });
    if (opts.online === false) {
      s.db.update(machine).set({ online: false }).where(eq(machine.id, id)).run();
      return id;
    }
    const seen: Array<Record<string, unknown>> = [];
    events.set(id, seen);
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, id, (event) => {
        seen.push(event as Record<string, unknown>);
      }),
    );
    return id;
  };
  return { s, events, addRunner };
}

function insertProject(
  s: TestServer,
  repo: { githubRepo: string } | { localPath: string; localMachineId: string } | null,
): string {
  const id = `proj-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(project)
    .values({
      id,
      name: id,
      teamId: s.team.id,
      ...(repo === null
        ? {}
        : 'githubRepo' in repo
          ? { repoKind: 'github' as const, githubRepo: repo.githubRepo }
          : {
              repoKind: 'local' as const,
              localPath: repo.localPath,
              localMachineId: repo.localMachineId,
            }),
    })
    .run();
  return id;
}

function gitCheckout(origin: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-handoff-checkout-'));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  if (origin !== null) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

type Receipt = 'pushed' | 'push_refused' | 'none';

async function parkedTask(
  r: Rig,
  source: string,
  projectId: string,
  opts: { receipt?: Receipt; pin?: boolean } = {},
) {
  const { s } = r;
  const dispatched = await req(s.app, 'POST', '/api/oar/worker-sessions', {
    machineId: source,
    runtime: 'antigravity',
    projectId,
    prompt: '给看板每一列加卡片计数框',
    clientMessageId: `client-${projectId}`,
  });
  expect(dispatched.status).toBe(200);
  const sessionId = ((await dispatched.json()) as { workerSessionId: string }).workerSessionId;
  const store = oarStreamStoreOf(s.ctx);
  store.writeSessionMetadata(sessionId, {
    ...(store.readSessionMetadata(sessionId) ?? {}),
    model: MODEL,
  });
  const receipt = opts.receipt ?? 'pushed';
  await store.append({
    sessionId,
    runEpoch: 1,
    records: [
      { oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: '已加上计数框。' } },
      {
        oarSeq: 1,
        at: nowMs(),
        kind: 'error',
        payload: { event: 'turn_ended', outcome: 'failed', failure: 'quota', reason: 'quota' },
      },
      ...(receipt === 'none'
        ? []
        : [
            {
              oarSeq: 2,
              at: nowMs(),
              kind: 'tool' as const,
              payload: gitReceiptStreamPayload({
                branch: `cairn/task-${sessionId}`,
                headSha: '17908e078e5b346382514d0a27391262df8897a3',
                ahead: 1,
                files: ['apps/web/src/board/column-count.ts'],
                pushed: receipt === 'pushed',
                reason: receipt === 'pushed' ? null : 'push_refused',
              }),
            },
          ]),
    ],
  });
  s.db
    .update(machine)
    .set({ capabilities: antigravity('limited') })
    .where(eq(machine.id, source))
    .run();
  applyOarQuotaWait(
    { db: s.db, hub: s.hub, user: s.user },
    {
      sessionId,
      teamId: s.team.id,
      block: {
        kind: 'quota',
        providerId: 'antigravity',
        label: 'Antigravity',
        reason: 'quota',
        retryAfterMs: 2 * HOUR_MS,
      },
    },
  );
  const todoId = `todo-${sessionId}`;
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: '给看板每一列加卡片计数框',
      phase: 'building',
      phaseAt: nowMs(),
      seqNum: 41,
      latestBuildId: sessionId,
      ...(opts.pin === true ? { routeOverride: { machineId: source } } : {}),
    })
    .run();
  return { sessionId, todoId };
}

async function targets(s: TestServer, sessionId: string) {
  const res = await req(s.app, 'GET', `/api/oar/sessions/${sessionId}/handoff-targets`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { targets: Array<{ machineId: string; name: string }> }).targets;
}

const handoff = (s: TestServer, sessionId: string, machineId: string) =>
  req(s.app, 'POST', `/api/oar/sessions/${sessionId}/handoff`, { machineId });

const sessionRow = (s: TestServer, sessionId: string) =>
  s.db.select().from(session).where(eq(session.id, sessionId)).get();

describe('a task out of quota continues on another runner', () => {
  test('offers each online runner whose account has quota for the model, and moves the task there', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'), { kind: 'local' });
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    r.addRunner('macbook', antigravity('limited'));
    r.addRunner('buildbox', antigravity('usable', false));
    r.addRunner('offline-box', antigravity('usable'), { online: false });
    const projectId = insertProject(r.s, { githubRepo: 'acme/board' });
    const { sessionId } = await parkedTask(r, source, projectId);

    expect(await targets(r.s, sessionId)).toEqual([{ machineId: mini, name: 'mac-mini' }]);

    const res = await handoff(r.s, sessionId, mini);
    expect(res.status).toBe(200);
    expect(sessionRow(r.s, sessionId)).toMatchObject({
      machineId: mini,
      status: 'opening',
      runEpoch: 2,
    });
    expect(quotaWaitForSession({ db: r.s.db }, sessionId)).toBeNull();
    expect(r.events.get(mini)?.find((event) => event.type === 'oar.worker')).toMatchObject({
      sessionId,
      runEpoch: 2,
      runtime: 'antigravity',
      model: MODEL,
      accountId: 'acct-usable',
      workspace: { repoKind: 'github', cloneUrl: 'https://github.com/acme/board.git' },
    });
    expect(r.events.get(source)?.filter((event) => event.runEpoch === 2)).toEqual([]);
  });

  test('refuses a runner whose account is out of quota too, and the task keeps waiting', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'));
    const macbook = r.addRunner('macbook', antigravity('limited'));
    const { sessionId } = await parkedTask(
      r,
      source,
      insertProject(r.s, { githubRepo: 'acme/board' }),
    );

    expect((await handoff(r.s, sessionId, macbook)).status).toBe(409);
    expect(sessionRow(r.s, sessionId)).toMatchObject({ machineId: source, status: 'rate_limited' });
  });

  test('refuses a runner that cannot run the task’s runtime', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'));
    const buildbox = r.addRunner('buildbox', antigravity('usable', false));
    const { sessionId } = await parkedTask(
      r,
      source,
      insertProject(r.s, { githubRepo: 'acme/board' }),
    );

    expect((await handoff(r.s, sessionId, buildbox)).status).toBe(409);
    expect(sessionRow(r.s, sessionId)).toMatchObject({ machineId: source, status: 'rate_limited' });
  });

  test('a local project moves as a clone of its folder’s git origin', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'), { kind: 'local' });
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    const localPath = gitCheckout('https://github.com/acme/cairn.git');
    const projectId = insertProject(r.s, { localPath, localMachineId: source });
    const { sessionId } = await parkedTask(r, source, projectId);

    expect((await targets(r.s, sessionId)).map((target) => target.machineId)).toEqual([mini]);
    expect((await handoff(r.s, sessionId, mini)).status).toBe(200);
    expect(r.events.get(mini)?.find((event) => event.type === 'oar.worker')).toMatchObject({
      workspace: { repoKind: 'github', projectId, cloneUrl: 'https://github.com/acme/cairn.git' },
    });
  });

  test('a local project whose folder has no git origin stays on its runner', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'), { kind: 'local' });
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    const projectId = insertProject(r.s, { localPath: gitCheckout(null), localMachineId: source });
    const { sessionId } = await parkedTask(r, source, projectId);

    expect(await targets(r.s, sessionId)).toEqual([]);
    expect((await handoff(r.s, sessionId, mini)).status).toBe(409);
    expect(sessionRow(r.s, sessionId)).toMatchObject({ machineId: source, status: 'rate_limited' });
  });

  test('work whose push failed stays on its runner', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'));
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    const { sessionId } = await parkedTask(
      r,
      source,
      insertProject(r.s, { githubRepo: 'acme/board' }),
      {
        receipt: 'push_refused',
      },
    );

    expect(await targets(r.s, sessionId)).toEqual([]);
    expect((await handoff(r.s, sessionId, mini)).status).toBe(409);
    expect(sessionRow(r.s, sessionId)).toMatchObject({ machineId: source, status: 'rate_limited' });
  });

  test('a task that worked in a scratch folder stays on its runner', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'));
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    const { sessionId } = await parkedTask(r, source, insertProject(r.s, null), {
      receipt: 'none',
    });

    expect(await targets(r.s, sessionId)).toEqual([]);
    expect((await handoff(r.s, sessionId, mini)).status).toBe(409);
  });

  test('a task pinned to its runner is pinned to the runner it moved to', async () => {
    const r = rig();
    const source = r.addRunner('tw-dev', antigravity('usable'));
    const mini = r.addRunner('mac-mini', antigravity('usable'));
    const { sessionId, todoId } = await parkedTask(
      r,
      source,
      insertProject(r.s, { githubRepo: 'acme/board' }),
      { pin: true },
    );

    expect((await handoff(r.s, sessionId, mini)).status).toBe(200);
    expect(r.s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.routeOverride).toEqual({
      machineId: mini,
    });
  });
});
