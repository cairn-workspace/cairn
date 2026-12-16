import type { TasksQuery, TodoBoardMessage, TodoBoardResponse, TodoRecord as WireTodo, TodoSwarmSummary } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import {
  applyTeamStreamEvent,
  mergeBoardMessage,
  todoBoardQueryKey,
} from '../src/api/team-stream-cache.js';
import { OpenFileContext, type OpenFile } from '../src/board/file-pane.js';
import { OpenSwarmBoardContext } from '../src/board/open-task-context.js';
import {
  boardStatusTagMeta,
  insertBoardMention,
  resolveBoardAttachments,
  SwarmBoardPanel,
} from '../src/board/swarm-board-panel.js';
import { OpenedTaskDrawer } from '../src/board/task-stream-view.js';
import { TaskTrunk } from '../src/chief/chief-task-trunk.js';
import {
  hasSwarmActivity,
  SwarmCapsule,
  swarmMemberRoleKey,
  swarmMemberStateMeta,
  swarmStageMeta,
} from '../src/chief/swarm-capsule.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

function makeSummary(overrides: Partial<TodoSwarmSummary> = {}): TodoSwarmSummary {
  return {
    stage: 'bounced',
    tier: 'L2',
    messageCount: 3,
    bounceRound: 2,
    maxBounceRounds: 3,
    lastSeq: 3,
    members: [
      { name: 'author', role: 'author', state: 'working', sessionId: 'sess-author' },
      { name: 'verifier', role: 'verifier', state: 'sleeping', sessionId: 'sess-ver', readOnly: true },
    ],
    ...overrides,
  };
}

function makeTodo(overrides: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: 'todo-swarm-1',
    teamId: 'team-1',
    projectId: 'proj-1',
    title: '蜂群黑板抽屉验收',
    spec: 'spec',
    phase: 'building',
    phaseAt: 1_700_000_000_000,
    seqNum: 12,
    orderIndex: 1,
    assignment: null,
    agent: null,
    latestBuildId: 'sess-author',
    lastRunAt: 1_700_000_000_000,
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    v: 1,
    swarm: makeSummary(),
    ...overrides,
  };
}

function makeMessage(overrides: Partial<TodoBoardMessage> = {}): TodoBoardMessage {
  return {
    id: 'bm-1',
    seq: 1,
    todoId: 'todo-swarm-1',
    senderKind: 'author',
    senderName: 'author',
    sessionId: 'sess-author',
    mentions: ['verifier'],
    statusTag: 'ready',
    body: '@verifier [ready] 已提交首版界面与单测',
    attachmentIds: ['att-1'],
    attachments: [{ id: 'att-1', fileName: 'proof-1440.png', mimeType: 'image/png' }],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function wrapProviders(
  node: ReactNode,
  opts: {
    qc?: QueryClient;
    live?: boolean;
    openBoard?: (id: string) => void;
    openFile?: OpenFile;
    glances?: ReadonlyMap<string, TodoGlance>;
  } = {},
) {
  const qc = opts.qc ?? new QueryClient();
  const liveCtx = {
    live: opts.live ?? false,
    teamId: 'team-1',
    instanceQuery: undefined,
  };
  let content: ReactNode = createElement(
    OpenSwarmBoardContext.Provider,
    { value: opts.openBoard ?? (() => {}) },
    createElement(
      OpenFileContext.Provider,
      { value: opts.openFile ?? (() => {}) },
      opts.glances
        ? createElement(TodoGlanceContext.Provider, { value: opts.glances }, node)
        : node,
    ),
  );
  content = createElement(
    LiveDataContext.Provider,
    { value: liveCtx as never },
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        { initialEntries: ['/app?scenario=chief-swarm-board'] },
        createElement(I18nProvider, { initialLocale: 'zh', children: createElement(TooltipProvider, null, content) }),
      ),
    ),
  );
  return content;
}

describe('swarm stage & board pure helpers', () => {
  test('classifies swarm activity and semantic stage labels', () => {
    expect(hasSwarmActivity(null)).toBe(false);
    expect(hasSwarmActivity(undefined)).toBe(false);
    expect(hasSwarmActivity(makeSummary({ messageCount: 0, members: [] }))).toBe(false);
    expect(hasSwarmActivity(makeSummary())).toBe(true);

    expect(swarmStageMeta(makeSummary({ stage: 'authoring' })).labelKey).toBe('编写中');
    expect(swarmStageMeta(makeSummary({ stage: 'verifying' })).labelKey).toBe('独立复核中');
    expect(swarmStageMeta(makeSummary({ stage: 'bounced', bounceRound: 2 }))).toMatchObject({
      labelKey: '打回重修 #{round}',
      labelParams: { round: 2 },
    });
    expect(swarmStageMeta(makeSummary({ stage: 'approved' })).labelKey).toBe('复核通过');
    expect(swarmStageMeta(makeSummary({ stage: 'escalated' })).labelKey).toBe('需协调处理');
  });

  test('maps member roles, states, status tags, mentions, and attachments', () => {
    expect(swarmMemberRoleKey('author')).toBe('编写者');
    expect(swarmMemberRoleKey('verifier')).toBe('复核者');
    expect(swarmMemberRoleKey('chief')).toBe('Coordinator');
    expect(swarmMemberStateMeta('working').labelKey).toBe('工作中');
    expect(swarmMemberStateMeta('sleeping').labelKey).toBe('休眠');

    expect(boardStatusTagMeta('ready')?.labelKey).toBe('待复核');
    expect(boardStatusTagMeta('bounce')?.labelKey).toBe('打回');
    expect(boardStatusTagMeta('done')?.labelKey).toBe('通过');
    expect(boardStatusTagMeta('note')).toBeNull();

    expect(insertBoardMention('', 'verifier')).toBe('@verifier ');
    expect(insertBoardMention('请复核暗色对比度', 'verifier')).toBe('请复核暗色对比度 @verifier ');
    expect(insertBoardMention('@verifier 已补充截图', 'verifier')).toBe('@verifier 已补充截图');

    const resolved = resolveBoardAttachments(
      makeMessage({
        attachmentIds: ['att-1', 'att-2'],
        attachments: [{ id: 'att-1', fileName: 'shot.png', mimeType: 'image/png' }],
      }),
    );
    expect(resolved).toEqual([
      { id: 'att-1', fileName: 'shot.png', mimeType: 'image/png' },
      { id: 'att-2', fileName: 'att-2' },
    ]);
  });

  test('dedups and orders board SSE deltas while patching todo swarm caches', () => {
    const qc = new QueryClient();
    const wireTodo = {
      id: 'todo-swarm-1',
      teamId: 'team-1',
      projectId: 'proj-1',
      title: 'Test',
      spec: 'Spec',
      phase: 'building',
      phaseAt: 100,
      seqNum: 1,
      orderIndex: 1,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      buildHistory: [],
      sourceTodo: null,
      v: 1,
      createdBy: null,
      ownerId: null,
      sourceBuildId: null,
      sourceKind: null,
      sourceRef: null,
      output: 'code',
      owner: null,
    } as WireTodo;

    const initialBoard: TodoBoardResponse = {
      todoId: 'todo-swarm-1',
      head: 1,
      summary: makeSummary({ stage: 'authoring', messageCount: 1, bounceRound: 0, lastSeq: 1 }),
      members: [],
      messages: [makeMessage({ id: 'bm-1', seq: 1 })],
    };
    qc.setQueryData(todoBoardQueryKey('todo-swarm-1'), initialBoard);
    qc.setQueryData(['todo', 'todo-swarm-1'], wireTodo);
    qc.setQueryData(['todos', 'team-1'], [wireTodo]);
    qc.setQueryData<TasksQuery>(['tasks', 'team-1'], {
      entries: [{ kind: 'todo', ...wireTodo, section: 'working' }],
    });

    const nextSummary = makeSummary({ stage: 'bounced', messageCount: 2, bounceRound: 1, lastSeq: 2 });
    const msg2 = makeMessage({
      id: 'bm-2',
      seq: 2,
      senderKind: 'verifier',
      senderName: 'verifier',
      mentions: ['author'],
      statusTag: 'bounce',
      body: '@author [bounce] 390px 溢出',
    });

    applyTeamStreamEvent(qc, 'team-1', {
      type: 'todo.board',
      teamId: 'team-1',
      todoId: 'todo-swarm-1',
      head: 2,
      message: msg2,
      summary: nextSummary,
      members: nextSummary.members,
    });

    const updatedBoard = qc.getQueryData<TodoBoardResponse>(todoBoardQueryKey('todo-swarm-1'));
    expect(updatedBoard?.head).toBe(2);
    expect(updatedBoard?.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(updatedBoard?.summary?.stage).toBe('bounced');

    const deduped = mergeBoardMessage(updatedBoard, 'todo-swarm-1', {
      message: msg2,
      head: 2,
      summary: nextSummary,
      members: nextSummary.members,
    });
    expect(deduped.messages).toHaveLength(2);

    const patchedTodos = qc.getQueryData<WireTodo[]>(['todos', 'team-1']);
    expect(patchedTodos?.[0]?.swarm?.stage).toBe('bounced');
    expect(patchedTodos?.[0]?.swarm?.bounceRound).toBe(1);
    const patchedTasks = qc.getQueryData<TasksQuery>(['tasks', 'team-1']);
    const firstEntry = patchedTasks?.entries[0];
    expect(firstEntry?.kind === 'todo' ? firstEntry.swarm?.stage : null).toBe('bounced');
  });
});

describe('SwarmCapsule & SwarmBoardPanel SSR markup', () => {
  test('TaskTrunk renders zero SwarmCapsule chrome for non-swarm todos and renders collapsed capsule for active swarm todos', () => {
    const plainGlances = new Map<string, TodoGlance>([
      ['t-plain', { phase: 'building', title: '普通任务' }],
    ]);
    const plainHtml = renderToStaticMarkup(
      wrapProviders(createElement(TaskTrunk, { todoIds: ['t-plain'] }), { glances: plainGlances }) as never,
    );
    expect(plainHtml).toContain('普通任务');
    expect(plainHtml).not.toContain('data-testid="swarm-capsule"');

    const swarmGlances = new Map<string, TodoGlance>([
      ['t-swarm', { phase: 'building', title: '协作任务', swarm: makeSummary() }],
    ]);
    const swarmHtml = renderToStaticMarkup(
      wrapProviders(createElement(TaskTrunk, { todoIds: ['t-swarm'] }), { glances: swarmGlances }) as never,
    );
    expect(swarmHtml).toContain('data-testid="swarm-capsule"');
    expect(swarmHtml).toContain('打回重修 #2');
    expect(swarmHtml).toContain('查看黑板');
    expect(swarmHtml).not.toContain('data-testid="swarm-capsule-roster"');
    expect(swarmHtml).not.toContain('已提交首版界面');
  });

  test('SwarmCapsule omits empty state when swarm has no activity', () => {
    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(SwarmCapsule, {
          todoId: 't-empty',
          swarm: makeSummary({ messageCount: 0, members: [] }),
          rooted: true,
        }),
      ) as never,
    );
    expect(html).toBe('');
  });

  test('SwarmBoardPanel renders chronological #seq cards, roster pills, clickable attachments, and composer', () => {
    const qc = new QueryClient();
    const todo = makeTodo();
    const board: TodoBoardResponse = {
      todoId: todo.id,
      head: 2,
      summary: makeSummary({ stage: 'bounced', messageCount: 2, bounceRound: 1, lastSeq: 2 }),
      members: makeSummary().members ?? [],
      messages: [
        makeMessage({ seq: 1, statusTag: 'ready' }),
        makeMessage({
          id: 'bm-2',
          seq: 2,
          senderKind: 'verifier',
          senderName: 'verifier',
          mentions: ['author'],
          statusTag: 'bounce',
          body: '@author [bounce] 按钮高度不一致',
          attachmentIds: [],
          attachments: [],
        }),
      ],
    };
    qc.setQueryData(todoBoardQueryKey(todo.id), board);

    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(SwarmBoardPanel, {
          todo,
          onBack: vi.fn(),
          onClose: vi.fn(),
          onSwitchToThread: vi.fn(),
          toolbarSlot: null,
        }),
        { qc, live: true },
      ) as never,
    );
    expect(html).toContain('data-testid="swarm-board-panel"');
    expect(html).toContain('data-testid="swarm-board-roster"');
    expect(html).toContain('只读');
    expect(html).toContain('#1');
    expect(html).toContain('#2');
    expect(html).toContain('待复核');
    expect(html).toContain('打回');
    expect(html).toContain('data-testid="swarm-board-attachment-image"');
    expect(html).toContain('data-testid="swarm-board-composer"');
    expect(html).toContain('@author');
    expect(html).toContain('@verifier');
  });

  test('OpenedTaskDrawer renders SwarmBoardPanel when boardOpen is true', () => {
    const qc = new QueryClient();
    const todo = makeTodo();
    qc.setQueryData<TodoBoardResponse>(todoBoardQueryKey(todo.id), {
      todoId: todo.id,
      head: 0,
      summary: null,
      members: [],
      messages: [],
    });

    const html = renderToStaticMarkup(
      wrapProviders(
        createElement(OpenedTaskDrawer, {
          todos: [todo],
          openedTaskId: todo.id,
          boardOpen: true,
          onToggleBoard: vi.fn(),
          onOpenTask: vi.fn(),
          onClose: vi.fn(),
          toolbarSlot: null,
          children: createElement('div', null, 'list'),
        }),
        { qc, live: true },
      ) as never,
    );
    expect(html).toContain('data-testid="swarm-board-panel"');
    expect(html).toContain('暂无黑板动态');
  });
});
