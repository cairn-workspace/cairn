import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chiefMessage, chief as chiefTable, chiefThread, team } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { searchCoordinatorHistory } from '../src/runtime/coordinator/thread-search-index.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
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
  const threadId = coordinatorThreadRow(deps, ensureChief(deps, s.team.id)).id;
  let n = 0;
  const say = (role: 'user' | 'assistant', text: string, daysAgo: number, thread = threadId) => {
    n += 1;
    s.db
      .insert(chiefMessage)
      .values({
        id: `msg-${n}`,
        threadId: thread,
        role,
        content: [{ type: 'text', text }],
        createdAt: Date.now() - daysAgo * DAY + n,
      })
      .run();
  };
  return { s, threadId, say };
}

describe('coordinator search_history', () => {
  test('finds a fact the owner stated weeks ago, newest owner words first', () => {
    const h = harness();
    h.say('user', '发版窗口定在每周四晚上 10 点', 30);
    h.say('assistant', '好的，记下了：周四 22:00 发版。', 30);
    for (let i = 0; i < 50; i += 1) h.say('user', `闲聊 ${i}`, 10);
    const result = searchCoordinatorHistory(h.s.db, {
      teamId: h.s.team.id,
      threadId: h.threadId,
      query: '发版窗口',
    });
    expect(result.hits[0]).toMatchObject({ role: 'user', sameThread: true });
    expect(result.hits[0]?.text).toContain('周四晚上 10 点');
  });

  test('says there is no record instead of inventing one', () => {
    const h = harness();
    h.say('user', '发版窗口定在每周四晚上 10 点', 3);
    const result = searchCoordinatorHistory(h.s.db, {
      teamId: h.s.team.id,
      threadId: h.threadId,
      query: '数据库备份',
    });
    expect(result.hits).toEqual([]);
    expect(result.summary).toContain('do not guess');
    expect(result.summary).toContain('`dispatch_task`');
  });

  test('does not count the message that asks as an earlier one', () => {
    const h = harness();
    h.say('user', '上周的产品介绍先放着', 7);
    h.say('user', '把我写的产品介绍发我', 0);
    h.say('assistant', '我先找找产品介绍', 0);
    const find = (query: string) =>
      searchCoordinatorHistory(h.s.db, { teamId: h.s.team.id, threadId: h.threadId, query });
    expect(find('产品介绍').summary).toContain('1 earlier message match');
    const onlyTheAsk = find('发我');
    expect(onlyTheAsk.hits.map((hit) => hit.text)).toEqual(['把我写的产品介绍发我']);
    expect(onlyTheAsk.summary).toContain('`dispatch_task`');
  });

  test('never returns another team, and rejects an empty query', () => {
    const h = harness();
    h.s.db.insert(team).values({ id: 'team-other', name: 'Other', createdAt: 1 }).run();
    h.s.db
      .insert(chiefTable)
      .values({
        id: 'chief-other',
        teamId: 'team-other',
        userId: h.s.user.id,
        createdAt: 1,
      } as never)
      .run();
    h.s.db
      .insert(chiefThread)
      .values({
        id: 'thread-other',
        chiefId: 'chief-other',
        teamId: 'team-other',
        userId: h.s.user.id,
        title: 'Other',
        createdAt: 1,
        updatedAt: 1,
        sessionId: 'sess-other',
        sessionOpenedAt: 1,
      } as never)
      .run();
    h.say('user', '别人的发版窗口是周五', 1, 'thread-other');
    const result = searchCoordinatorHistory(h.s.db, {
      teamId: h.s.team.id,
      threadId: h.threadId,
      query: '发版窗口',
    });
    expect(result.hits).toEqual([]);
    expect(() => searchCoordinatorHistory(h.s.db, { teamId: h.s.team.id, query: '  ' })).toThrow();
  });

  test('ranks more matched words above newer messages, and counts one hit in the summary', () => {
    const h = harness();
    h.say('user', '发版窗口 周四', 5);
    h.say('user', '周四 去爬山', 1);
    const result = searchCoordinatorHistory(h.s.db, {
      teamId: h.s.team.id,
      threadId: h.threadId,
      query: '发版窗口 周四',
    });
    expect(result.hits.map((hit) => hit.text)).toEqual(['发版窗口 周四', '周四 去爬山']);
    const one = searchCoordinatorHistory(h.s.db, { teamId: h.s.team.id, query: '爬山' });
    expect(one.summary.startsWith('1 earlier message match.')).toBe(true);
  });

  test('keeps a message of exactly the snippet size whole and cuts a longer one around the first match', () => {
    const h = harness();
    const exact = `${'a'.repeat(200)}目标${'b'.repeat(38)}`;
    expect([...exact].length).toBe(240);
    h.say('user', exact, 2);
    const whole = searchCoordinatorHistory(h.s.db, { teamId: h.s.team.id, query: '目标' });
    expect(whole.hits[0]?.text).toBe(exact);

    const long = `开头${'x'.repeat(400)}结尾${'y'.repeat(100)}`;
    h.say('user', long, 1);
    const cut = searchCoordinatorHistory(h.s.db, { teamId: h.s.team.id, query: '开头 结尾' });
    const text = cut.hits[0]?.text ?? '';
    expect(text.startsWith('开头')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
    expect([...text].length).toBe(241);
  });

  test('is a searchable tool, not always loaded', async () => {
    const h = harness();
    h.say('user', '发版窗口定在每周四晚上 10 点', 30);
    const store = new OarStreamStore({ db: h.s.db, streamsDir: join(h.s.dataDir, 'streams') });
    const tools = buildCoordinatorMcpTools({
      db: h.s.db,
      store,
      machineHub: {
        connectionId: () => undefined,
        isConnected: () => true,
        onDisconnect: () => () => {},
        sendToMachine: vi.fn(() => true),
      },
      secretBox: h.s.secretBox,
      teamId: h.s.team.id,
      sessionId: 'coord-history',
      threadId: h.threadId,
      attachmentsDir: h.s.attachmentsDir,
      dataDir: h.s.dataDir,
      memoryWrite: vi.fn(() => ({ ok: true })),
      automations: vi.fn(() => ({ ok: true })),
    });
    const memory = tools.find((entry) => entry.name === 'memory_search');
    for (const args of [{ query: '产品介绍' }, { action: 'list' }]) {
      const empty = JSON.stringify(await memory?.invoke(args));
      expect(empty).toContain('`dispatch_task`');
      expect(empty).not.toContain('stop searching');
    }
    const tool = tools.find((entry) => entry.name === 'search_history');
    expect(tool).toBeDefined();
    expect(COORDINATOR_CORE_TOOL_NAMES as readonly string[]).not.toContain('search_history');
    const out = (await tool?.invoke({ query: '发版' })) as { hits: Array<{ text: string }> };
    expect(out.hits[0]?.text).toContain('周四');
  });
});
