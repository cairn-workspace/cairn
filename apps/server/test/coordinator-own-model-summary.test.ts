import { join } from 'node:path';
import type { Runtime } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { compactionMarkerOf } from '../src/runtime/conversations/compaction-state.js';
import { readCompactionSummary } from '../src/runtime/conversations/compaction-summary.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

const THREAD = 'thread-own';
const isSummary = (text: string) => text.includes('Answer with one JSON object');
const isFlush = (text: string) => text.includes('[memory_flush]');
const SUMMARY = JSON.stringify({ lead: 'They chose a peacock blue button.' });

function boot(summaryAnswer: string | null = SUMMARY) {
  const server = bootServer({});
  disposables.push(() => server.dispose());
  const at = Date.now();
  server.db
    .insert(chief)
    .values({ id: 'chief-own', teamId: server.team.id, userId: server.user.id, createdAt: at })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-own',
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: 'sess-own',
      sessionOpenedAt: at,
      title: THREAD,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  let opened = 0;
  const log: { native: string; what: 'asked' | 'answered' | 'closed'; text: string }[] = [];
  const runtime: Runtime = {
    ...createCoordinatorRuntimeRegistry().get('pi'),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session() {
      opened += 1;
      const id = `native-${opened}`;
      return createFakeCoordinatorSession({
        id,
        onDispose: () => log.push({ native: id, what: 'closed', text: '' }),
        onPrompt: (text, emit) => {
          log.push({ native: id, what: 'asked', text });
          if (isSummary(text) && summaryAnswer === null) return;
          const tokens = text.includes('long talk') && !isSummary(text) ? 140_000 : 1_000;
          setTimeout(() => {
            log.push({ native: id, what: 'answered', text });
            emit([
              { kind: 'text_delta', text: isSummary(text) ? (summaryAnswer ?? '') : 'ok' },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: tokens, output: 1 },
                  context: { tokens, contextWindow: 200_000, percent: tokens / 2000 },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          }, 20);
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
    user: server.user,
    registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    defaultRuntime: 'pi',
  });
  disposables.push(() => supervisor.disposeAll());
  let count = 0;
  const store = (role: 'user' | 'assistant' | 'system', content: string) => {
    count += 1;
    server.db
      .insert(chiefMessage)
      .values({ id: `m-${count}`, threadId: THREAD, role, content, createdAt: at + count })
      .run();
  };
  const say = async (prompt: string) => {
    store('user', JSON.stringify(prompt));
    const turn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: THREAD,
      kind: 'user',
      prompt,
      messageId: `m-${count}`,
    });
    expect(turn.status).toBe('completed');
  };
  const summaries = () =>
    server.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, THREAD))
      .all()
      .flatMap((row) => compactionMarkerOf(row.content)?.summary ?? []);
  return { server, supervisor, say, store, summaries, log };
}

test('a background compaction swaps in only with a summary written by the conversation model', async () => {
  const { supervisor, say, summaries, log } = boot();
  await say('long talk about the button');
  const first = supervisor.getThreadSessionId(THREAD);
  await expect
    .poll(() => supervisor.getThreadSessionId(THREAD), { timeout: 5_000 })
    .not.toBe(first);
  expect(summaries()).toMatchObject([
    { source: 'model', lead: 'They chose a peacock blue button.' },
  ]);
  await say('which one?');
  expect(log.findLast((entry) => entry.what === 'asked')?.text).toContain(
    'They chose a peacock blue button.',
  );
});

test('the session that saves the memory stays open until it is done', async () => {
  const { supervisor, say, log } = boot();
  await say('long talk about the button');
  const first = supervisor.getThreadSessionId(THREAD);
  await expect
    .poll(() => supervisor.getThreadSessionId(THREAD), { timeout: 5_000 })
    .not.toBe(first);
  const native = log.find((entry) => isFlush(entry.text))?.native;
  const steps = log.filter((entry) => entry.native === native && !isSummary(entry.text));
  expect(steps.map((entry) => entry.what)).toEqual(['asked', 'answered', 'closed']);
});

test('an idle compaction is summarized by the conversation model as well', async () => {
  const { supervisor, say, summaries } = boot();
  await say('talk about the button');
  await supervisor.compactThread(THREAD, 'context_threshold');
  await expect.poll(summaries, { timeout: 5_000 }).toMatchObject([{ source: 'model' }]);
});

test('stopping the server ends a summary that is still being written', async () => {
  const { supervisor, say, log } = boot(null);
  await say('talk about the button');
  const pendingCompact = supervisor.compactThread(THREAD, 'context_threshold').catch(() => null);
  await expect
    .poll(() => log.some((entry) => isSummary(entry.text)), { timeout: 5_000 })
    .toBe(true);
  const native = log.find((entry) => isSummary(entry.text))?.native;
  await supervisor.disposeAll();
  await pendingCompact;
  expect(log.some((entry) => entry.native === native && entry.what === 'closed')).toBe(true);
});

test('a long stretch is summarized up to its newest message, also when the answer has words around it', async () => {
  const { server, store } = boot();
  for (let i = 0; i < 260; i += 1) store('user', JSON.stringify(`remark number ${i}.`));
  store(
    'system',
    JSON.stringify({ kind: 'compaction', firstKept: 'x', entries: 1, boundaryAt: null }),
  );
  let asked = '';
  const { summary } = await readCompactionSummary(
    {
      db: server.db,
      summarize: async (prompt) => {
        asked = prompt;
        return `Here it is:\n${SUMMARY}\nDone.`;
      },
    },
    { teamId: server.team.id, userId: server.user.id, threadId: THREAD },
    'm-261',
  );
  expect(asked).toContain('remark number 259.');
  expect(summary?.source).toBe('model');
});
