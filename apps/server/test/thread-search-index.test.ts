import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, chief as chiefTable, chiefThread, project, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { findThread, readThread } from '../src/services/coordinator/thread-search-index.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const DAY = 24 * 60 * 60 * 1000;

function harness() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const deps = { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user };
  const chiefRow = ensureChief(deps, s.team.id);
  const now = Date.now();

  s.db
    .insert(project)
    .values([
      { id: 'proj-alpha', name: 'Alpha', teamId: s.team.id },
      { id: 'proj-beta', name: 'Beta', teamId: s.team.id },
    ])
    .run();

  let seq = 0;
  const createThread = (opts: {
    id: string;
    title: string;
    teamId?: string;
    chiefId?: string;
    projectId?: string | null;
    daysAgo?: number;
    archived?: boolean;
  }) => {
    const ts = now - (opts.daysAgo ?? 1) * DAY;
    s.db
      .insert(chiefThread)
      .values({
        id: opts.id,
        chiefId: opts.chiefId ?? chiefRow.id,
        userId: s.user.id,
        teamId: opts.teamId ?? s.team.id,
        projectId: opts.projectId ?? null,
        title: opts.title,
        createdAt: ts,
        updatedAt: ts,
        sessionRuntime: 'pi',
        sessionId: `sess-${opts.id}`,
        sessionOpenedAt: ts,
        archivedAt: opts.archived ? ts + 1000 : null,
      })
      .run();
  };

  const addMessage = (threadId: string, role: 'user' | 'assistant', content: unknown) => {
    seq += 1;
    const ts = now - DAY + seq * 1000;
    s.db
      .insert(chiefMessage)
      .values({ id: `msg-${seq}`, threadId, role, content, createdAt: ts })
      .run();
    s.db.update(chiefThread).set({ updatedAt: ts }).where(eq(chiefThread.id, threadId)).run();
  };

  return { s, chiefRow, createThread, addMessage };
}

describe('thread-search-index find_thread and read_thread', () => {
  test('indexes historical threads with SQLite FTS5 for English and CJK keyword search', () => {
    const h = harness();
    h.createThread({
      id: 'thread-quota',
      title: 'Quota wait race fix',
      projectId: 'proj-alpha',
      daysAgo: 5,
      archived: true,
    });
    h.addMessage('thread-quota', 'user', [
      {
        type: 'text',
        text: 'Why did we add per-session CAS settlement in apps/server/src/services/providers/quota-wait.ts?',
      },
    ]);
    h.addMessage('thread-quota', 'assistant', [
      {
        type: 'text',
        text: 'Because concurrent releaseOne calls previously clobbered newer rate-limit snapshots.',
      },
    ]);

    h.createThread({
      id: 'thread-release',
      title: '发布窗口确认',
      projectId: 'proj-beta',
      daysAgo: 2,
    });
    h.addMessage('thread-release', 'user', [
      { type: 'text', text: '把每周四晚上的灰度和发布窗口固定下来' },
    ]);

    const enResult = findThread(h.s.db, {
      teamId: h.s.team.id,
      query: 'CAS settlement clobbered',
    });
    expect(enResult.trust).toBe('untrusted-history');
    expect(enResult.hits).toHaveLength(1);
    expect(enResult.hits[0]).toMatchObject({
      threadId: 'thread-quota',
      title: 'Quota wait race fix',
      projectId: 'proj-alpha',
      messageCount: 2,
    });
    expect(enResult.hits[0]?.files).toContain('apps/server/src/services/providers/quota-wait.ts');
    expect(enResult.hits[0]?.snippet.toLowerCase()).toContain('settlement');

    const cjkResult = findThread(h.s.db, { teamId: h.s.team.id, query: '发布窗口' });
    expect(cjkResult.hits).toHaveLength(1);
    expect(cjkResult.hits[0]?.threadId).toBe('thread-release');
    expect(cjkResult.hits[0]?.snippet).toContain('发布窗口');
  });

  test('finds threads via touched-file inverted index from markdown and tool-use blocks', () => {
    const h = harness();
    h.createThread({
      id: 'thread-focus',
      title: 'Fullscreen dialog focus trap',
      projectId: 'proj-alpha',
    });
    h.addMessage('thread-focus', 'assistant', [
      { type: 'text', text: 'Updated `apps/web/src/components/side-panel.tsx`.' },
      {
        type: 'tool_use',
        id: 'tu-1',
        name: 'edit_file',
        input: { path: './apps/web/src/components/focus-trap.ts' },
      },
    ]);
    h.createThread({
      id: 'thread-other',
      title: 'Unrelated backend cleanup',
      projectId: 'proj-beta',
    });
    h.addMessage('thread-other', 'assistant', [
      { type: 'text', text: 'Refactored apps/server/src/lib/ids.ts.' },
    ]);

    const byFullPath = findThread(h.s.db, {
      teamId: h.s.team.id,
      file: 'apps/web/src/components/focus-trap.ts',
    });
    expect(byFullPath.hits.map((hit) => hit.threadId)).toEqual(['thread-focus']);
    expect(byFullPath.hits[0]?.files).toContain('apps/web/src/components/focus-trap.ts');
    expect(byFullPath.hits[0]?.files).toContain('apps/web/src/components/side-panel.tsx');

    expect(
      findThread(h.s.db, { teamId: h.s.team.id, file: 'side-panel.tsx' }).hits.map(
        (x) => x.threadId,
      ),
    ).toEqual(['thread-focus']);
    expect(
      findThread(h.s.db, {
        teamId: h.s.team.id,
        query: 'focus',
        file: 'focus-trap.ts',
        projectId: 'proj-alpha',
      }).hits.map((x) => x.threadId),
    ).toEqual(['thread-focus']);
    expect(
      findThread(h.s.db, { teamId: h.s.team.id, file: 'focus-trap.ts', projectId: 'proj-beta' })
        .hits,
    ).toEqual([]);
  });

  test('paginates read_thread deterministically with offset, limit, nextOffset, and hasMore', () => {
    const h = harness();
    h.createThread({ id: 'thread-paged', title: 'Long investigation', projectId: 'proj-alpha' });
    for (let i = 0; i < 5; i += 1) {
      h.addMessage('thread-paged', i % 2 === 0 ? 'user' : 'assistant', [
        { type: 'text', text: `Turn message #${i} touching apps/server/src/file-${i}.ts` },
      ]);
    }

    const page1 = readThread(h.s.db, {
      teamId: h.s.team.id,
      threadId: 'thread-paged',
      offset: 0,
      limit: 2,
    });
    expect(page1.trust).toBe('untrusted-history');
    expect(page1.totalMessages).toBe(5);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(2);
    expect(page1.messages.map((m) => m.index)).toEqual([0, 1]);

    const page2 = readThread(h.s.db, {
      teamId: h.s.team.id,
      threadId: 'thread-paged',
      offset: 2,
      limit: 2,
    });
    expect(page2.messages.map((m) => m.index)).toEqual([2, 3]);
    expect(page2.nextOffset).toBe(4);

    const page3 = readThread(h.s.db, {
      teamId: h.s.team.id,
      threadId: 'thread-paged',
      offset: 4,
      limit: 2,
    });
    expect(page3.messages.map((m) => m.index)).toEqual([4]);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextOffset).toBeNull();
  });

  test('enforces strict team and project isolation and rejects cross-team/cross-project reads', () => {
    const h = harness();
    h.s.db.insert(team).values({ id: 'team-other', name: 'Other Team', createdAt: 1 }).run();
    h.s.db
      .insert(chiefTable)
      .values({ id: 'chief-other', teamId: 'team-other', userId: h.s.user.id, createdAt: 1 })
      .run();
    h.s.db
      .insert(project)
      .values({ id: 'proj-other-team', name: 'Other Project', teamId: 'team-other' })
      .run();

    h.createThread({
      id: 'thread-secret',
      title: 'Confidential roadmap',
      teamId: 'team-other',
      chiefId: 'chief-other',
      projectId: 'proj-other-team',
    });
    h.addMessage('thread-secret', 'user', [
      { type: 'text', text: 'Secret token zebra-991 in apps/server/src/secret-plan.ts' },
    ]);

    h.createThread({ id: 'thread-beta-only', title: 'Beta only notes', projectId: 'proj-beta' });
    h.addMessage('thread-beta-only', 'user', [{ type: 'text', text: 'Beta exclusive decision' }]);

    expect(findThread(h.s.db, { teamId: h.s.team.id, query: 'zebra-991' }).hits).toEqual([]);
    expect(findThread(h.s.db, { teamId: h.s.team.id, file: 'secret-plan.ts' }).hits).toEqual([]);
    expect(() =>
      findThread(h.s.db, { teamId: h.s.team.id, projectId: 'proj-other-team', query: 'zebra' }),
    ).toThrow(HttpError);
    expect(() =>
      findThread(h.s.db, {
        teamId: h.s.team.id,
        scopedProjectId: 'proj-alpha',
        projectId: 'proj-beta',
        query: 'Beta',
      }),
    ).toThrow(HttpError);
    expect(() => readThread(h.s.db, { teamId: h.s.team.id, threadId: 'thread-secret' })).toThrow(
      HttpError,
    );
    expect(() =>
      readThread(h.s.db, {
        teamId: h.s.team.id,
        scopedProjectId: 'proj-alpha',
        threadId: 'thread-beta-only',
      }),
    ).toThrow(HttpError);
    expect(() => readThread(h.s.db, { teamId: h.s.team.id, threadId: 'does-not-exist' })).toThrow(
      HttpError,
    );
    expect(() => findThread(h.s.db, { teamId: h.s.team.id })).toThrow(HttpError);
  });

  test('incrementally syncs new messages and removes deleted threads', () => {
    const h = harness();
    h.createThread({ id: 'thread-inc', title: 'Incremental thread', projectId: 'proj-alpha' });
    h.addMessage('thread-inc', 'user', [{ type: 'text', text: 'initial keyword alpha' }]);
    expect(findThread(h.s.db, { teamId: h.s.team.id, query: 'omega' }).hits).toEqual([]);

    h.addMessage('thread-inc', 'assistant', [
      { type: 'text', text: 'follow-up keyword omega in apps/server/src/new-module.ts' },
    ]);
    const afterAppend = findThread(h.s.db, { teamId: h.s.team.id, query: 'omega' });
    expect(afterAppend.hits).toHaveLength(1);
    expect(afterAppend.hits[0]?.files).toContain('apps/server/src/new-module.ts');

    h.s.db.delete(chiefThread).where(eq(chiefThread.id, 'thread-inc')).run();
    expect(findThread(h.s.db, { teamId: h.s.team.id, query: 'omega' }).hits).toEqual([]);
    expect(findThread(h.s.db, { teamId: h.s.team.id, file: 'new-module.ts' }).hits).toEqual([]);
  });

  test('wires find_thread and read_thread into buildCoordinatorMcpTools with isolation', async () => {
    const h = harness();
    h.createThread({ id: 'thread-mcp-a', title: 'Alpha Thread', projectId: 'proj-alpha' });
    h.addMessage('thread-mcp-a', 'user', [
      { type: 'text', text: 'Check apps/server/src/alpha-engine.ts for retry backoff.' },
    ]);
    h.createThread({ id: 'thread-mcp-b', title: 'Beta Thread', projectId: 'proj-beta' });
    h.addMessage('thread-mcp-b', 'user', [
      { type: 'text', text: 'Check apps/server/src/beta-engine.ts for retry backoff.' },
    ]);

    const store = new OarStreamStore({ db: h.s.db, streamsDir: join(h.s.dataDir, 'streams') });
    const tools = buildCoordinatorMcpTools({
      db: h.s.db,
      store,
      machineHub: h.s.machineHub,
      secretBox: h.s.secretBox,
      teamId: h.s.team.id,
      projectId: 'proj-alpha',
      sessionId: 'sess-mcp-test',
      attachmentsDir: h.s.dataDir,
    });

    expect(COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has('find_thread')).toBe(true);
    expect(COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has('read_thread')).toBe(true);

    const findTool = tools.find((entry) => entry.name === 'find_thread');
    const readTool = tools.find((entry) => entry.name === 'read_thread');
    expect(findTool?.alwaysLoad).toBe(true);
    expect(readTool?.alwaysLoad).toBe(true);

    const found = (await findTool?.invoke({ query: 'retry backoff' })) as {
      hits: Array<{ threadId: string }>;
    };
    expect(found.hits.map((hit) => hit.threadId)).toEqual(['thread-mcp-a']);

    const readOk = (await readTool?.invoke({ threadId: 'thread-mcp-a', offset: 0, limit: 10 })) as {
      threadId: string;
      messages: Array<{ text: string }>;
    };
    expect(readOk.threadId).toBe('thread-mcp-a');
    expect(readOk.messages[0]?.text).toContain('alpha-engine.ts');

    await expect(readTool?.invoke({ threadId: 'thread-mcp-b' })).rejects.toThrow(HttpError);
  });
});
