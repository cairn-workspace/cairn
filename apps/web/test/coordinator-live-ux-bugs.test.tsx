import type { ChiefGetResponse, ChiefThread, ConversationMessagesResponse, TranscriptRow } from '@cairn/shared';
import { type InfiniteData, QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { activityLabel } from '../src/api/activity.js';
import { liveTextStore } from '../src/api/live-thinking.js';
import { mapChief } from '../src/api/mappers.js';
import { cacheMessage } from '../src/api/message-cache.js';
import { workingRowLast } from '../src/coordinator/chief-conversation.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { applyLiveTextToChiefStream } from '../src/coordinator/use-chief-surface.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import type { ChiefStreamItem } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

describe('coordinator live streaming UX regressions', () => {
  test('ChiefStreamRow keeps the live activity indicator visible below streamed assistant text', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(
            MessageScrollerProvider,
            null,
            createElement(
              MessageScroller,
              null,
              createElement(ChiefStreamRow, {
                item: {
                  kind: 'streaming',
                  label: '正在查看附件…',
                  text: '我先看一下你的截图。',
                },
                joinsPrev: false,
                joinsNext: false,
              }),
            ),
          ),
        }),
      ),
    );

    expect(html).toContain('data-testid="chief-streaming-text"');
    expect(html).toContain('我先看一下你的截图。');
    expect(html).toContain('data-testid="typing-dots"');
    expect(html).toContain('正在查看附件…');
    expect(html.indexOf('我先看一下你的截图。')).toBeLessThan(html.indexOf('正在查看附件…'));
  });

  test('workingRowLast keeps streamed assistant text above mid-turn user messages and moves only the live status below', () => {
    const stream: ChiefStreamItem[] = [
      { kind: 'user', id: 'u1', text: '看看截图' },
      {
        kind: 'streaming',
        label: '正在查看附件…',
        text: '我先看一下你的截图。',
      },
      { kind: 'user', outboxKey: 'k2', text: '你不用看我的截图', delivery: 'sending' },
    ];

    const ordered = workingRowLast(stream);

    expect(ordered.map((item) => item.kind)).toEqual(['user', 'robot', 'user', 'streaming']);
    expect(ordered[1]).toMatchObject({ kind: 'robot', markdown: '我先看一下你的截图。' });
    expect(ordered[2]).toMatchObject({ kind: 'user', text: '你不用看我的截图' });
    expect(ordered[3]).toMatchObject({ kind: 'streaming', label: '正在查看附件…' });
    expect(ordered[3]?.kind === 'streaming' ? ordered[3].text : undefined).toBeUndefined();
  });

  test('workingRowLast leaves live streamed text intact when trailing user items are only queued or held', () => {
    const stream: ChiefStreamItem[] = [
      { kind: 'user', id: 'u1', text: '看看截图' },
      {
        kind: 'streaming',
        label: '正在查看附件…',
        text: '我先看一下你的截图。',
      },
      { kind: 'user', id: 'u2', text: '排队中的下一条', pending: 'queued' },
    ];

    const ordered = workingRowLast(stream);

    expect(ordered).toBe(stream);
  });

  test('applyLiveTextToChiefStream hoists pre-steer liveText above marked steering messages and keeps post-steer liveText below', () => {
    const baseStream: ChiefStreamItem[] = [
      { kind: 'user', id: 'u1', text: '看看截图' },
      { kind: 'user', id: 'u2', text: '你不用看我的截图', pending: 'steering' },
      { kind: 'streaming', label: '正在查看附件…' },
    ];

    const preSteer = applyLiveTextToChiefStream(
      baseStream,
      '我先看一下你的截图。',
      new Set(['u2']),
    );
    expect(preSteer.map((item) => item.kind)).toEqual(['user', 'robot', 'user', 'streaming']);
    expect(preSteer[1]).toMatchObject({ kind: 'robot', markdown: '我先看一下你的截图。' });
    expect(preSteer[2]).toMatchObject({ kind: 'user', id: 'u2', pending: 'steering' });
    expect(preSteer[3]).toMatchObject({ kind: 'streaming', label: '正在查看附件…' });

    const postSteer = applyLiveTextToChiefStream(baseStream, '好的，那我不看截图了。', new Set());
    expect(postSteer.map((item) => item.kind)).toEqual(['user', 'user', 'streaming']);
    expect(postSteer[2]).toMatchObject({
      kind: 'streaming',
      text: '好的，那我不看截图了。',
    });
  });

  test('cacheMessage inserts a sealed pre-steer assistant message in chronological createdAt order before a later user message', () => {
    const qc = new QueryClient();
    const convId = 'chief-chronological-test';
    const user1: TranscriptRow = {
      id: 'u1',
      role: 'user',
      content: '看看截图',
      createdAt: 1000,
    };
    const user2: TranscriptRow = {
      id: 'u2',
      role: 'user',
      content: '你不用看我的截图',
      createdAt: 3000,
    };
    const preSteerAssistant: TranscriptRow = {
      id: 'chief-msg-step1-steer-s1',
      role: 'assistant',
      content: [{ type: 'text', text: '我先看一下你的截图。' }],
      createdAt: 2999,
    };

    cacheMessage(qc, convId, user1);
    cacheMessage(qc, convId, user2);
    cacheMessage(qc, convId, preSteerAssistant);

    const data = qc.getQueryData<InfiniteData<ConversationMessagesResponse>>([
      'messages',
      convId,
      'pages',
    ]);
    expect(data?.pages[0]?.messages.map((m) => m.id)).toEqual([
      'u1',
      'chief-msg-step1-steer-s1',
      'u2',
    ]);
  });

  test('activityLabel translates known Coordinator tool names into natural Chinese copy without leaking raw names', () => {
    expect(activityLabel({ stepId: 's1', phase: 'tool', tool: 'read_attachment', at: 1 })).toEqual({
      label: '正在查看附件…',
    });
    expect(activityLabel({ stepId: 's1', phase: 'tool', tool: 'dispatch_task', at: 1 })).toEqual({
      label: '正在派发任务…',
    });
    expect(activityLabel({ stepId: 's1', phase: 'tool', tool: 'docs', at: 1 })).toEqual({
      label: '正在执行工具：{n}',
      vars: { n: 'docs' },
    });
  });

  test('liveTextStore retains clear semantics for terminal step cleanup', () => {
    liveTextStore.clear('c-term');
    liveTextStore.append('c-term', '我先看一下你的截图。');
    expect(liveTextStore.getVisible('c-term', new Set())).toBe('我先看一下你的截图。');
    liveTextStore.clear('c-term');
    expect(liveTextStore.getVisible('c-term', new Set())).toBe('');
  });

  test('mapChief keeps live streaming row below a sealed interim segment while turn runs, and drops it with the run once the final reply lands', () => {
    const env: ChiefGetResponse = {
      chief: {
        id: 'chief-1',
        teamId: 'team-1',
        userId: 'user-1',
        agent: { agentId: 'agent-1' },
        lastTurnAt: null,
        createdAt: 1,
      },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      outage: null,
    };
    const runningThread: ChiefThread = {
      id: 'chief-home',
      chiefId: 'chief-1',
      userId: 'user-1',
      teamId: 'team-1',
      projectId: null,
      title: 'Coordinator',
      createdAt: 1,
      updatedAt: 2,
      lastTurnAt: null,
      session: { runtime: 'pi', id: 'sess-1', openedAt: 1 },
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: { phase: 'chief' },
      turnRunning: true,
      pending: [],
      turnQueue: null,
      waitingRerun: null,
    };

    const midTurn = mapChief(env, {
      threads: [runningThread],
      activeThreadId: 'chief-home',
      messages: [
        { id: 'u1', role: 'user', content: '排查两个问题', createdAt: 10 },
        {
          id: 'chief-msg-u1-seg-0',
          role: 'assistant',
          content: [{ type: 'text', text: '前面发了一句话。' }],
          createdAt: 20,
        },
      ],
      activity: { stepId: 'u1', phase: 'tool', tool: 'dispatch_task', at: 30 },
    });
    expect(midTurn.stream?.map((item) => item.kind)).toEqual(['user', 'robot', 'streaming']);
    expect(midTurn.stream?.[1]).toMatchObject({ kind: 'robot', markdown: '前面发了一句话。' });
    expect(midTurn.stream?.[2]).toMatchObject({ kind: 'streaming', label: '正在派发任务…' });

    const withNextLive = applyLiveTextToChiefStream(midTurn.stream ?? [], '新开任务排查。');
    expect(withNextLive.map((item) => item.kind)).toEqual(['user', 'robot', 'streaming']);
    expect(withNextLive[1]).toMatchObject({ kind: 'robot', markdown: '前面发了一句话。' });
    expect(withNextLive[2]).toMatchObject({
      kind: 'streaming',
      text: '新开任务排查。',
      label: '正在派发任务…',
    });

    const settledFrame = mapChief(env, {
      threads: [runningThread],
      activeThreadId: 'chief-home',
      messages: [
        { id: 'u1', role: 'user', content: '排查两个问题', createdAt: 10 },
        {
          id: 'chief-msg-u1-seg-0',
          role: 'assistant',
          content: [{ type: 'text', text: '前面发了一句话。' }],
          createdAt: 20,
        },
        {
          id: 'chief-msg-u1',
          role: 'assistant',
          content: [{ type: 'text', text: '新开任务排查。' }],
          createdAt: 40,
        },
      ],
      activity: null,
    });
    expect(settledFrame.stream?.map((item) => item.kind)).toEqual([
      'user',
      'robot',
      'robot',
      'streaming',
    ]);

    const endedFrame = mapChief(env, {
      threads: [{ ...runningThread, activeRun: null, turnRunning: false }],
      activeThreadId: 'chief-home',
      messages: [
        { id: 'u1', role: 'user', content: '排查两个问题', createdAt: 10 },
        {
          id: 'chief-msg-u1',
          role: 'assistant',
          content: [{ type: 'text', text: '新开任务排查。' }],
          createdAt: 40,
        },
      ],
      activity: null,
    });
    expect(endedFrame.stream?.map((item) => item.kind)).toEqual(['user', 'robot']);
  });
});
