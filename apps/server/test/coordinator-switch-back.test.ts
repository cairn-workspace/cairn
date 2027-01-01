import { join } from 'node:path';
import type { Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, expect, test, vi } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

const THREAD = 'thread-back';
type Agent = 'one' | 'two';

function boot() {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now();
  server.db
    .insert(chief)
    .values({ id: 'chief-back', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-back',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-back',
      sessionOpenedAt: at,
      title: THREAD,
      createdAt: at,
      updatedAt: at,
    })
    .run();

  let opened = 0;
  const prompts: { native: string; text: string }[] = [];
  const lost = new Set<string>();
  const runtime: Runtime = {
    ...createCoordinatorRuntimeRegistry().get('acp'),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation, options: SessionOptions) {
      if (options.resume !== undefined && lost.has(options.resume)) {
        throw new Error(`session not found: ${options.resume}`);
      }
      opened += 1;
      const id = options.resume ?? `native-${opened}`;
      return createFakeCoordinatorSession({
        id,
        onPrompt: (text, emit) => {
          prompts.push({ native: id, text });
          queueMicrotask(() => {
            emit([
              { kind: 'tool_call_started', callId: 'seen', tool: 'list_tasks' },
              { kind: 'tool_call_ended', callId: 'seen', result: 'ok' },
              { kind: 'text_delta', text: id },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
        },
      });
    },
  };
  const start = () => {
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { acp: runtime } }),
      defaultRuntime: 'acp',
      loadAppendSystemPrompt: () => null,
    });
    disposables.push(() => supervisor.disposeAll());
    return supervisor;
  };
  let clock = at;
  let count = 0;
  const store = (role: 'user' | 'assistant', content: string) => {
    clock += 1_000;
    count += 1;
    server.db
      .insert(chiefMessage)
      .values({
        id: `m-${count}`,
        threadId: THREAD,
        role,
        content: JSON.stringify(content),
        createdAt: clock,
      })
      .run();
  };
  const target = (agent: Agent) => ({
    teamId: server.team.id,
    threadId: THREAD,
    runtime: 'acp' as const,
    provider: `acp:${agent}`,
    model: `${agent}/model`,
  });
  const say = async (supervisor: OarCoordinatorSupervisor, agent: Agent, prompt: string) => {
    store('user', prompt);
    const turn = await supervisor.runTurn({
      ...target(agent),
      kind: 'user',
      prompt,
      messageId: `m-${count}`,
    });
    expect(turn.status).toBe('completed');
    store('assistant', `answer to ${prompt}`);
    return prompts.at(-1) ?? { native: '', text: '' };
  };
  return { start, say, target, lost };
}

test('switching back goes on in the session that was left and tells it only what it missed', async () => {
  const { start, say } = boot();
  const supervisor = start();
  const first = await say(supervisor, 'one', 'blue button');
  const other = await say(supervisor, 'two', 'font Inter');
  expect(other.native).not.toBe(first.native);
  expect(other.text).toContain('blue button');

  const back = await say(supervisor, 'one', 'and now?');
  expect(back.native).toBe(first.native);
  expect(back.text).toContain('font Inter');
  expect(back.text).not.toContain('blue button');

  const again = await say(supervisor, 'two', 'and there?');
  expect(again.native).toBe(other.native);
  expect(again.text).toContain('and now?');
  expect(again.text).not.toContain('font Inter');
});

test('it also holds across a restart', async () => {
  const { start, say } = boot();
  const before = start();
  const first = await say(before, 'one', 'blue button');
  await say(before, 'two', 'font Inter');
  await before.disposeAll();
  const back = await say(start(), 'one', 'and now?');
  expect(back.native).toBe(first.native);
  expect(back.text).toContain('font Inter');
});

test('a session left more than an hour ago is not used again; a new one gets the conversation', async () => {
  const { start, say } = boot();
  const supervisor = start();
  const first = await say(supervisor, 'one', 'blue button');
  await say(supervisor, 'two', 'font Inter');
  const real = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(real + 2 * 60 * 60_000);
  const back = await say(supervisor, 'one', 'and now?');
  expect(back.native).not.toBe(first.native);
  expect(back.text).toContain('blue button');
  expect(back.text).toContain('font Inter');
});

test('a session that is gone is replaced and gets the whole conversation', async () => {
  const { start, say, lost } = boot();
  const supervisor = start();
  const first = await say(supervisor, 'one', 'blue button');
  await say(supervisor, 'two', 'font Inter');
  lost.add(first.native);
  const back = await say(supervisor, 'one', 'and now?');
  expect(back.native).not.toBe(first.native);
  expect(back.text).toContain('blue button');
});

test('a session that was opened but never told the conversation is told all of it later', async () => {
  const { start, say, target } = boot();
  const before = start();
  await say(before, 'one', 'blue button');
  await before.disposeAll();
  const between = start();
  await between.prewarmThread(target('two'));
  await say(between, 'one', 'round button');
  const other = await say(between, 'two', 'which button?');
  expect(other.text).toContain('blue button');
  expect(other.text).toContain('round button');
});
