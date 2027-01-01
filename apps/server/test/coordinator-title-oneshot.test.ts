import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Runtime, SessionOptions } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, session as sessionTable } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { runManagedTitleRefine } from '../src/runtime/coordinator/oar-coordinator-supervisor/title-oneshot.js';
import { distillConciseTaskTitle } from '../src/runtime/coordinator/task-title.js';
import { createFakeCoordinatorSession } from './fake-coordinator-session.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

async function setupTitleRefineHost(opts: {
  readonly replyText?: string;
  readonly stall?: boolean;
  readonly onPromptEntered?: () => void;
}) {
  const s = bootServer({ authToken: 'owner-token-title-oneshot' });
  disposables.push(() => s.dispose());
  const store = oarStreamStoreOf(s.ctx);
  const streamsDir = join(s.dataDir, 'streams');
  const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
  const now = Date.now();
  const threadId = 'chief-title-oneshot-main';
  s.db
    .insert(chief)
    .values({ id: 'chief-1', teamId: s.team.id, userId: s.user.id, createdAt: now })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-1',
      teamId: s.team.id,
      userId: s.user.id,
      title: 'Main thread',
      sessionId: 'sess-main-coord',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const mainSession = await store.createSessionIfAbsent({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: 'pi',
    parentChiefThreadId: threadId,
    dispatchClientMessageId: threadId,
  });

  const openedOptions: SessionOptions[] = [];
  let disposedCount = 0;
  const runtime: Runtime = {
    ...createCoordinatorRuntimeRegistry().get('pi'),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation, options: SessionOptions) {
      openedOptions.push(options);
      return createFakeCoordinatorSession({
        id: `native-title-${openedOptions.length}`,
        onPrompt: (_input, emit) => {
          opts.onPromptEntered?.();
          if (opts.stall) return;
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: opts.replyText ?? '修复首页归档点击' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
        },
        onDispose: () => {
          disposedCount += 1;
        },
      });
    },
  };

  const scratchSessions = new Set<{ close(): Promise<void> }>();
  const state = {
    deps: { db: s.db, store },
    registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    lifecycleStore,
    scratchSessions,
    disposingAll: false,
  };
  const managed = {
    teamId: s.team.id,
    threadId,
    runtime: 'pi' as const,
    cwd: s.dataDir,
    model: 'pi/test-model',
    effort: undefined,
    env: undefined,
    accountId: undefined,
    accountEnv: undefined,
  };

  return {
    s,
    threadId,
    mainSessionId: mainSession.session.id,
    state,
    managed,
    openedOptions,
    disposedCount: () => disposedCount,
  };
}

describe('runManagedTitleRefine isolation & cancellation', () => {
  test('runs tool-free (mcpServers: []), never hijacks parentChiefThreadId stream, and disposes cleanly', async () => {
    const h = await setupTitleRefineHost({ replyText: '修复首页归档点击' });
    const result = await runManagedTitleRefine(h.state, h.managed, 'Summarize title');

    expect(result).toBe('修复首页归档点击');
    expect(h.openedOptions).toHaveLength(1);
    expect(h.openedOptions[0]?.mcpServers ?? []).toEqual([]);
    expect(h.disposedCount()).toBe(1);
    expect(h.state.scratchSessions.size).toBe(0);

    // Ephemeral title session must NOT set parentChiefThreadId so loadCoordinatorRecords
    // still selects only the live main Coordinator session for this thread.
    const allCoordSessions = h.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'coordinator'))
      .all();
    expect(allCoordSessions).toHaveLength(2);
    const titleSession = allCoordSessions.find((row) => row.id !== h.mainSessionId);
    expect(titleSession).toBeDefined();
    expect(titleSession?.parentChiefThreadId).toBeNull();
    expect(titleSession?.dispatchClientMessageId).toMatch(/^task-title:/);

    const apiRes = await h.s.app.request('/api/oar/sessions?kind=coordinator&limit=100', {
      headers: { Authorization: 'Bearer owner-token-title-oneshot' },
    });
    expect(apiRes.status).toBe(200);
    const body = (await apiRes.json()) as {
      sessions: Array<{ id: string; parentChiefThreadId: string | null }>;
    };
    const own = body.sessions.filter((entry) => entry.parentChiefThreadId === h.threadId);
    expect(own).toHaveLength(1);
    expect(own[0]?.id).toBe(h.mainSessionId);
  });

  test('disposes immediately on timeout and AbortSignal without leaking sessions', async () => {
    const hTimeout = await setupTitleRefineHost({ stall: true });
    const timedOut = await runManagedTitleRefine(hTimeout.state, hTimeout.managed, 'Stalled', {
      timeoutMs: 30,
    });
    expect(timedOut).toBeNull();
    expect(hTimeout.disposedCount()).toBe(1);
    expect(hTimeout.state.scratchSessions.size).toBe(0);

    const promptGate: { resolve?: () => void } = {};
    const promptEntered = new Promise<void>((resolve) => {
      promptGate.resolve = resolve;
    });
    const hAbort = await setupTitleRefineHost({
      stall: true,
      onPromptEntered: () => promptGate.resolve?.(),
    });
    const controller = new AbortController();
    const pending = runManagedTitleRefine(hAbort.state, hAbort.managed, 'Aborted', {
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    await promptEntered;
    controller.abort();
    expect(await pending).toBeNull();
    expect(hAbort.disposedCount()).toBe(1);
    expect(hAbort.state.scratchSessions.size).toBe(0);
  });

  test('.dockerignore keeps docs and site doc sources available for apps/server/build.mjs', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const dockerignore = readFileSync(join(repoRoot, '.dockerignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(dockerignore).not.toContain('docs');
    expect(dockerignore).not.toContain('site');
    expect(dockerignore).toContain('!site/src/content/docs');
    expect(dockerignore).toContain('!site/public/docs');
    expect(dockerignore).toContain('!site/public/llms.txt');
  });
});

describe('a title cut to length', () => {
  test.each([
    ['修改 site/index.html 标题并把卡片边框改成深灰色', '修改 site/index.html'],
    ['让 Claude Sonnet 重新核对登录页面的全部跳转逻辑和文案', '让 Claude Sonnet 重新核对'],
  ])('ends after a whole word: %s', (source, start) => {
    const title = distillConciseTaskTitle(source);
    expect(title.startsWith(start)).toBe(true);
    const ends = new Set(
      [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(source)].map(
        ({ index, segment }) => index + segment.length,
      ),
    );
    expect(ends.has(title.length)).toBe(true);
  });
});
