import { join } from 'node:path';
import type { Runtime } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { compactionMarkerOf } from '../src/runtime/conversations/compaction-state.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

const THREAD = 'thread-change';
type Agent = 'one' | 'two';
const isSummary = (text: string) => text.includes('Answer with one JSON object');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function boot(opts: { answers: boolean } = { answers: true }) {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now() - 100_000;
  server.db
    .insert(chief)
    .values({ id: 'chief-change', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-change',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-change',
      sessionOpenedAt: at,
      title: THREAD,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  const prompts: { model: string; text: string }[] = [];
  const closed: string[] = [];
  let opened = 0;
  const runtime: Runtime = {
    ...createCoordinatorRuntimeRegistry().get('acp'),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation, options) {
      opened += 1;
      const model = options.model ?? '';
      let asked = '';
      return createFakeCoordinatorSession({
        id: options.resume ?? `native-${opened}`,
        onDispose: () => closed.push(asked),
        onPrompt: (text, emit) => {
          asked = text;
          prompts.push({ model, text });
          if (isSummary(text) && !opts.answers) return;
          queueMicrotask(() =>
            emit([
              { kind: 'tool_call_started', callId: 'seen', tool: 'list_tasks' },
              { kind: 'tool_call_ended', callId: 'seen', result: 'ok' },
              { kind: 'text_delta', text: isSummary(text) ? '{"lead":"SUMMARY-OF-ALL"}' : 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]),
          );
        },
      });
    },
  };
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
    modelChangeSettleMs: 30,
  });
  disposables.push(() => supervisor.disposeAll());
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
  const target = (agent: Agent) => ({
    teamId: server.team.id,
    threadId: THREAD,
    runtime: 'acp' as const,
    provider: `acp:${agent}`,
    model: `${agent}/model`,
  });
  const say = async (agent: Agent, prompt: string) => {
    store('user', prompt);
    const turn = await supervisor.runTurn({
      ...target(agent),
      kind: 'user',
      prompt,
      messageId: `m-${count}`,
    });
    expect(turn.status).toBe('completed');
    return prompts.at(-1)?.text ?? '';
  };
  const talk = (messages: number) => {
    for (let i = 0; i < messages; i += 1) store('user', `remark ${i}. ${'x'.repeat(2_000)}`);
  };
  const pick = (from: Agent, to: Agent) => supervisor.noteModelPicked(target(from), target(to));
  const asked = () => prompts.filter((prompt) => isSummary(prompt.text));
  const markers = () =>
    server.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, THREAD))
      .all()
      .filter((row) => compactionMarkerOf(row.content) !== null).length;
  return { supervisor, say, talk, pick, asked, markers, closed };
}

test('a long conversation is summarized by the model it leaves, and the next one gets it', async () => {
  const { say, talk, pick, asked, markers } = boot();
  await say('one', 'peacock blue');
  talk(40);
  pick('one', 'two');
  await expect.poll(() => asked().length, { timeout: 3_000 }).toBe(1);
  expect(asked()[0]?.model).toContain('one');
  await pause(50);
  expect(markers()).toBe(0);
  const heard = await say('two', 'go on');
  expect(heard).toContain('SUMMARY-OF-ALL');
  expect(heard).toContain('remark 39.');
  expect(heard).not.toContain('remark 1.');
  expect(markers()).toBe(1);
});

test('a short conversation is handed over in full, without a summary', async () => {
  const { say, talk, pick, asked } = boot();
  await say('one', 'peacock blue');
  talk(20);
  pick('one', 'two');
  await pause(120);
  expect(asked()).toEqual([]);
  const heard = await say('two', 'go on');
  expect(heard).toContain('peacock blue');
  expect(heard).toContain(`remark 0. ${'x'.repeat(2_000)}`);
});

test('picking the old model again before the pause is over starts nothing', async () => {
  const { say, talk, pick, asked, markers } = boot();
  await say('one', 'peacock blue');
  talk(40);
  pick('one', 'two');
  pick('two', 'one');
  await pause(120);
  expect(asked()).toEqual([]);
  expect(await say('one', 'go on')).not.toContain('SUMMARY-OF-ALL');
  expect(markers()).toBe(0);
});

test('a message sent before the summary is ready stops it and carries the newest messages', async () => {
  const { say, talk, pick, asked, closed } = boot({ answers: false });
  await say('one', 'peacock blue');
  talk(40);
  pick('one', 'two');
  await expect.poll(() => asked().length, { timeout: 3_000 }).toBe(1);
  const heard = await say('two', 'go on');
  expect(heard).toContain('remark 39.');
  expect(heard).toContain('remark 20.');
  await expect.poll(() => closed.some(isSummary), { timeout: 3_000 }).toBe(true);
});
