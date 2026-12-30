import { join } from 'node:path';
import type { Runtime, SessionOptions } from '@cairn/oar-runtime';
import type { HarnessRuntime } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { compactionMarkerOf } from '../src/services/conversations/compaction-state.js';
import {
  COORDINATOR_DISALLOWED_HOST_TOOLS,
  coordinatorDisallowedToolsForRuntime,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

const THREAD = 'thread-every';
const real = createCoordinatorRuntimeRegistry();
const HARNESSES = [...real.list()];
const isSummary = (text: string) => text.includes('Answer with one JSON object');

function boot() {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now() - 200_000;
  server.db
    .insert(chief)
    .values({ id: 'chief-every', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-every',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-every',
      sessionOpenedAt: at,
      title: THREAD,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  let opened = 0;
  const heard: { harness: string; native: string; text: string }[] = [];
  const fake = (harness: HarnessRuntime): Runtime => {
    const base = real.get(harness);
    const { refusedSessionOptions: baseRefused, ...rest } = base;
    const { disallowedTools: _disallowed, ...otherRefused } = baseRefused ?? {};
    const refusedSessionOptions = harness === 'acp' ? baseRefused : otherRefused;
    return {
      ...rest,
      ...(refusedSessionOptions !== undefined && Object.keys(refusedSessionOptions).length > 0
        ? { refusedSessionOptions }
        : {}),
      async installation() {
        return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
      },
      async session(_installation, options: SessionOptions) {
        opened += 1;
        const native = options.resume ?? `native-${opened}`;
        return createFakeCoordinatorSession({
          id: native,
          onPrompt: (text, emit) => {
            heard.push({ harness, native, text });
            queueMicrotask(() =>
              emit([
                { kind: 'text_delta', text: isSummary(text) ? '{"lead":"SUMMARY"}' : 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]),
            );
          },
        });
      },
    };
  };
  const overrides = Object.fromEntries(HARNESSES.map((id) => [id, fake(id)]));
  const start = () => {
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      user: server.user,
      homeDir: server.dataDir,
      registry: createCoordinatorRuntimeRegistry({ overrides }),
      loadAppendSystemPrompt: () => null,
      modelChangeSettleMs: 10,
    });
    disposables.push(() => supervisor.disposeAll());
    return supervisor;
  };
  let count = 0;
  const store = (role: 'user' | 'assistant', content: string) => {
    count += 1;
    server.db
      .insert(chiefMessage)
      .values({
        id: `m-${count}`,
        threadId: THREAD,
        role,
        content: JSON.stringify(content),
        createdAt: at + count * 1_000,
      })
      .run();
  };
  const target = (runtime: HarnessRuntime) => ({
    teamId: server.team.id,
    threadId: THREAD,
    runtime,
    provider: runtime === 'acp' ? 'acp:agent' : runtime,
    model: runtime === 'acp' ? 'agent/model' : 'model',
  });
  const say = async (
    supervisor: OarCoordinatorSupervisor,
    runtime: HarnessRuntime,
    prompt: string,
  ) => {
    store('user', prompt);
    const turn = await supervisor.runTurn({
      ...target(runtime),
      kind: 'user',
      prompt,
      messageId: `m-${count}`,
    });
    expect(turn.status).toBe('completed');
    store('assistant', `answer to ${prompt}`);
    return heard.findLast((entry) => !isSummary(entry.text)) ?? { native: '', text: '' };
  };
  const summaries = () =>
    server.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, THREAD))
      .all()
      .flatMap((row) => compactionMarkerOf(row.content)?.summary?.source ?? []);
  return { start, say, store, target, summaries, heard };
}

test('the list below is every harness a Coordinator can run on', () => {
  expect(HARNESSES.length).toBeGreaterThan(5);
  expect(new Set(HARNESSES).size).toBe(HARNESSES.length);
});

test('runtimes declaring refusedSessionOptions.disallowedTools fall back cleanly while supported runtimes enforce disallowedTools', () => {
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    let refusedNonAcp = 0;
    let supported = 0;
    for (const harness of HARNESSES) {
      const rt = real.get(harness);
      if (rt.refusedSessionOptions?.disallowedTools === undefined) {
        supported += 1;
        expect(coordinatorDisallowedToolsForRuntime(rt, harness)).toEqual(
          COORDINATOR_DISALLOWED_HOST_TOOLS,
        );
        continue;
      }
      expect(coordinatorDisallowedToolsForRuntime(rt, harness)).toBeUndefined();
      if (harness !== 'acp') {
        refusedNonAcp += 1;
        expect(infoSpy).toHaveBeenCalledWith(
          expect.stringContaining(`${harness} refuses disallowedTools`),
        );
      }
    }
    expect(supported).toBeGreaterThan(0);
    expect(refusedNonAcp).toBeGreaterThan(0);
  } finally {
    infoSpy.mockRestore();
  }
});

test('antigravity opens a Coordinator session cleanly with isolated workspace cwd and zero connector_* tools', async () => {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now() - 10_000;
  server.db
    .insert(chief)
    .values({ id: 'chief-agy', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: 'thread-agy',
      chiefId: 'chief-agy',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-agy',
      sessionOpenedAt: at,
      title: 'thread-agy',
      createdAt: at,
      updatedAt: at,
    })
    .run();
  const baseAgy = real.get('antigravity');
  const seenOptions: SessionOptions[] = [];
  const agyFake: Runtime = {
    ...baseAgy,
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake-agy', version: '1.0.0' };
    },
    async session(_installation, options: SessionOptions) {
      seenOptions.push(options);
      return createFakeCoordinatorSession({
        id: 'native-agy-1',
        onPrompt: (_text, emit) => {
          queueMicrotask(() =>
            emit([
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]),
          );
        },
      });
    },
  };
  const streamsDir = join(server.dataDir, 'streams');
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  const supervisor = new OarCoordinatorSupervisor({
    db: server.db,
    store: new OarStreamStore({ db: server.db, streamsDir }),
    streamsDir,
    attachmentsDir: server.attachmentsDir,
    machineHub: server.machineHub,
    box: server.secretBox,
    user: server.user,
    homeDir: server.dataDir,
    defaultCwd: '/repos/should-never-be-used',
    registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: agyFake } }),
    loadAppendSystemPrompt: () => null,
  });
  disposables.push(() => supervisor.disposeAll());
  try {
    const turn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-agy',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: 'model',
      kind: 'user',
      prompt: 'hi',
    });
    expect(turn.status).toBe('completed');
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.cwd).toBe(join(streamsDir, 'workspaces', 'thread-agy'));
    expect(seenOptions[0]?.disallowedTools).toBeUndefined();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('antigravity refuses disallowedTools'),
    );
  } finally {
    infoSpy.mockRestore();
  }
});

describe.each(HARNESSES)('%s', (harness) => {
  const other: HarnessRuntime = harness === 'claude' ? 'codex' : 'claude';

  test('goes on in its session after a restart, and after turns on another model', async () => {
    const { start, say } = boot();
    const before = start();
    const first = await say(before, harness, 'blue button');
    await before.disposeAll();
    const after = start();
    expect((await say(after, harness, 'round button')).native).toBe(first.native);
    const away = await say(after, other, 'font Inter');
    expect(away.text).toContain('blue button');
    expect(away.text).toContain('round button');
    const back = await say(after, harness, 'and now?');
    expect(back.native).toBe(first.native);
    expect(back.text).toContain('font Inter');
    expect(back.text).not.toContain('blue button');
  });

  test('writes the summary of a long conversation that moves on, and of an idle one', async () => {
    const { start, say, store, target, summaries, heard } = boot();
    const supervisor = start();
    await say(supervisor, harness, 'blue button');
    for (let i = 0; i < 40; i += 1) store('user', `remark ${i}. ${'x'.repeat(2_000)}`);
    supervisor.noteModelPicked(target(harness), target(other));
    await expect
      .poll(() => heard.filter((entry) => isSummary(entry.text)).length, { timeout: 5_000 })
      .toBe(1);
    expect(heard.find((entry) => isSummary(entry.text))?.harness).toBe(harness);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(summaries()).toEqual([]);
    expect((await say(supervisor, other, 'go on')).text).toContain('SUMMARY');
    await say(supervisor, harness, 'back again');
    await supervisor.compactThread(THREAD, 'idle_pre_ttl');
    await expect.poll(summaries, { timeout: 5_000 }).toEqual(['model', 'model']);
    expect(heard.findLast((entry) => isSummary(entry.text))?.harness).toBe(harness);
  });
});
