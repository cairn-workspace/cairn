import { join } from 'node:path';
import type { Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

const THREAD = 'thread-carry';

function boot(tokensByTurn: (text: string) => number) {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now();
  server.db
    .insert(chief)
    .values({ id: 'chief-carry', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-carry',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-carry',
      sessionOpenedAt: at,
      title: THREAD,
      createdAt: at,
      updatedAt: at,
    })
    .run();

  let opened = 0;
  const heard = new Map<string, string[]>();
  const runtime: Runtime = {
    ...createCoordinatorRuntimeRegistry().get('pi'),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation, options: SessionOptions) {
      opened += 1;
      const id = options.resume ?? `native-${opened}`;
      const prompts = heard.get(id) ?? [];
      heard.set(id, prompts);
      return createFakeCoordinatorSession({
        id,
        onPrompt: (input, emit) => {
          const text = typeof input === 'string' ? input : JSON.stringify(input);
          prompts.push(text);
          const tokens = tokensByTurn(text);
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: id },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: tokens, output: 1 },
                  context: { tokens, contextWindow: 200_000, percent: tokens / 2000 },
                },
              },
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
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());
    return supervisor;
  };
  let messages = 0;
  const say = async (supervisor: OarCoordinatorSupervisor, prompt: string) => {
    messages += 1;
    server.db
      .insert(chiefMessage)
      .values({
        id: `m-${messages}`,
        threadId: THREAD,
        role: 'user',
        content: JSON.stringify(prompt),
        createdAt: Date.now(),
      })
      .run();
    const turn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: THREAD,
      kind: 'user',
      prompt,
      messageId: `m-${messages}`,
    });
    expect(turn.status).toBe('completed');
    return turn.assistantText;
  };
  const everythingHeard = (native: string) => (heard.get(native) ?? []).join('\n');
  return { start, say, everythingHeard };
}

const compacted = async (supervisor: OarCoordinatorSupervisor, first: string) =>
  await expect
    .poll(() => supervisor.getThreadSessionId(THREAD), { timeout: 5_000 })
    .not.toBe(first);

test('after a background compaction and a restart the conversation goes on in the new session', async () => {
  const { start, say, everythingHeard } = boot((text) => (text.includes('long') ? 140_000 : 1_000));
  const before = start();
  await say(before, 'long talk about the blue button');
  const first = before.getThreadSessionId(THREAD) ?? '';
  await compacted(before, first);
  const native = await say(before, 'the font is Inter');
  await before.disposeAll();
  const after = start();
  expect(await say(after, 'which font?')).toBe(native);
  expect(everythingHeard(native)).toContain('the font is Inter');
});

test('a restart right after a compaction still tells the new session what was said', async () => {
  const { start, say, everythingHeard } = boot((text) => (text.includes('long') ? 140_000 : 1_000));
  const before = start();
  await say(before, 'long talk about the blue button');
  await compacted(before, before.getThreadSessionId(THREAD) ?? '');
  await before.disposeAll();
  const native = await say(start(), 'which button?');
  expect(everythingHeard(native)).toContain('long talk about the blue button');
  expect(native).not.toBe('native-1');
});

test('the same holds when the idle session was compacted in place', async () => {
  const { start, say, everythingHeard } = boot(() => 1_000);
  const before = start();
  const old = await say(before, 'talk about the blue button');
  await before.compactThread(THREAD, 'context_threshold');
  await before.disposeAll();
  const native = await say(start(), 'which button?');
  expect(native).not.toBe(old);
  expect(everythingHeard(native)).toContain('talk about the blue button');
});
