import type { ModelSource, StreamRecord, TopModel } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import { LiveDataContext } from '../src/api/provider.js';
import { designSrcdoc } from '../src/board/design/srcdoc.js';
import { TasksScheduleList } from '../src/board/tasks-schedule-list.js';
import { ChiefStreamRow } from '../src/chief/chief-message-rows.js';
import { chooseSelectionPopupSide } from '../src/chief/selection-reply-model.js';
import { discloseSteps, groupThreadEvents } from '../src/chief/thread-activity.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { ScheduleRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  displayItemOfStreamRecord,
  effectiveWorkerStreamStatus,
  type OarStreamDisplayItem,
} from '../src/oar/stream-model.js';
import { OarStepTrace, OarStreamView } from '../src/oar/stream-view.js';
import { workerChiefStream } from '../src/oar/worker-conversation.js';
import { FrequentModelsCard } from '../src/resources/frequent-models-card.js';
import { scheduleTitle } from '../src/schedules/schedule-model.js';

const NOW = Date.UTC(2026, 11, 16, 10, 0);

function itemOf(kind: StreamRecord['kind'], payload: unknown, globalSeq: number): OarStreamDisplayItem {
  return displayItemOfStreamRecord({
    sessionId: 'session-qa',
    runEpoch: 1,
    oarSeq: globalSeq,
    at: NOW + globalSeq * 1000,
    globalSeq,
    kind,
    payload,
  });
}

function renderWithProviders(
  node: ReturnType<typeof createElement>,
  options: { locale?: 'zh' | 'en'; live?: boolean; queryClient?: QueryClient } = {},
): string {
  const { locale = 'zh', live = false, queryClient = new QueryClient() } = options;
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: queryClient,
      children: createElement(LiveDataContext.Provider, {
        value: {
          live,
          teamId: 'team-1',
          userName: 'xmon',
          user: { displayName: 'xmon', avatarUrl: null },
          instanceQuery: undefined,
        },
        children: createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: locale,
            children: createElement(TooltipProvider, {
              children: node,
            }),
          }),
        }),
      }),
    }),
  );
}

describe('Defect 1 (qa-eec51fb3f8b1): Coordinator cron schedules distinguish prompt titles and cadence', () => {
  const hourlyCairn: ScheduleRecord = {
    id: 'sched-hourly',
    teamId: 'team-1',
    projectId: 'proj-cairn',
    todoId: null,
    chiefThreadId: 'thread-cairn',
    kind: 'cron',
    cron: '15 * * * *',
    at: null,
    tz: 'Asia/Shanghai',
    nextRunAt: NOW + 3_600_000,
    prompt: '\n\n# 巡检 Cairn 生产健康与 qa-inbox 缺陷\n请检查 prod 15 项门禁并汇报',
    enabled: false,
    pausedReason: 'human_takeover',
    createdBy: 'u1',
    todo: null,
    thread: { id: 'thread-cairn', title: 'Cairn', projectName: 'Cairn' },
  };

  const fourHourCairn: ScheduleRecord = {
    ...hourlyCairn,
    id: 'sched-4h',
    cron: '0 */4 * * *',
    prompt: '- 定时回归 4 视口浅深色截图并同步报告\n附加明细',
  };

  test('scheduleTitle uses the first meaningful line of prompt when todo is null', () => {
    expect(scheduleTitle(hourlyCairn)).toBe('巡检 Cairn 生产健康与 qa-inbox 缺陷');
    expect(scheduleTitle(fourHourCairn)).toBe('定时回归 4 视口浅深色截图并同步报告');
    expect(scheduleTitle({ ...hourlyCairn, prompt: '   \n  ' })).toBe('Cairn');
  });

  test('TasksScheduleList prefixes Coordinator schedule subtitles with project/thread, cadence, and status', () => {
    const qc = new QueryClient();
    qc.setQueryData(['schedules'], [hourlyCairn, fourHourCairn]);
    const html = renderWithProviders(
      createElement(TasksScheduleList, {
        projectId: null,
        now: NOW,
        candidates: [],
        candidatesQuery: undefined,
      }),
      { live: true, queryClient: qc },
    );

    expect(html).toContain('巡检 Cairn 生产健康与 qa-inbox 缺陷');
    expect(html).toContain('定时回归 4 视口浅深色截图并同步报告');
    expect(html).toContain('Cairn · 每小时运行 · 你接管了对话，自动化已暂停');
    expect(html).toContain('Cairn · 每 4 小时 · 你接管了对话，自动化已暂停');
  });
});

describe('Defect 2 (qa-31412934b413): SelectionQuoteBox avoids covering message first-line header', () => {
  test('chooseSelectionPopupSide flips below on line 2+ selections, multi-line replies, and viewport top collisions', () => {
    const choose = chooseSelectionPopupSide;

    expect(
      choose!({
        selectionRect: { top: 200, bottom: 220 },
        firstLineRect: { top: 200, bottom: 220 },
        popupHeight: 44,
        viewportHeight: 900,
      }),
    ).toBe('top');

    expect(
      choose!({
        selectionRect: { top: 224, bottom: 244 },
        firstLineRect: { top: 200, bottom: 220 },
        popupHeight: 44,
        viewportHeight: 900,
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 224, bottom: 244 },
        firstLineRect: { top: 200, bottom: 220 },
        popupHeight: 84,
        viewportHeight: 900,
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 32, bottom: 52 },
        firstLineRect: { top: 32, bottom: 52 },
        popupHeight: 44,
        viewportHeight: 900,
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 845, bottom: 865 },
        firstLineRect: { top: 820, bottom: 840 },
        popupHeight: 44,
        viewportHeight: 900,
      }),
    ).toBe('top');
  });
});

describe('Defect 3 (qa-9864c3742782): TaskDetailStreamBar never shows 正在思考 on terminal tasks', () => {
  const stepsEndingInThinking = [
    itemOf('tool', { name: 'read_file', input: { path: 'a.ts' }, output: { ok: true }, endedAt: NOW + 10 }, 1),
    itemOf('thinking', { delta: { text: '分析错误原因' } }, 2),
  ];

  test('OarStreamView with failed/cancelled status shows interrupted copy and never 正在思考', () => {
    const failedHtml = renderWithProviders(
      createElement(OarStreamView, {
        displayMode: 'worker',
        streamStatus: 'failed',
        items: stepsEndingInThinking,
      }),
    );
    expect(failedHtml).not.toContain('正在思考');
    expect(failedHtml).not.toContain('data-status="running"');
    expect(failedHtml).toContain('已在第 2 步中断');

    const doneHtml = renderWithProviders(
      createElement(OarStreamView, {
        displayMode: 'worker',
        streamStatus: 'done',
        items: stepsEndingInThinking,
      }),
    );
    expect(doneHtml).not.toContain('正在思考');
    expect(doneHtml).toContain('已执行 2 步');
    expect(doneHtml).toContain('思考记录');
  });

  test('workerChiefStream + discloseSteps + ChiefStreamRow settle thinking trace on failed/stopped/done tasks', () => {
    const failedStatus = effectiveWorkerStreamStatus('running', 'failed');
    const failedRows = discloseSteps(
      groupThreadEvents(
        workerChiefStream(
          [...stepsEndingInThinking, itemOf('error', { message: '服务商不接受这个 API key' }, 3)],
          failedStatus,
        ).map((item, i) => ({ item, i })),
      ),
      'steps',
      failedStatus,
    );
    const trace = failedRows.find(({ item }) => item.kind === 'step-group');
    expect(trace).toBeDefined();
    const html = renderWithProviders(
      createElement(MessageScrollerProvider, {
        children: createElement(MessageScroller, {
          children: createElement(ChiefStreamRow, { item: trace!.item }),
        }),
      }),
    );
    expect(html).not.toContain('正在思考');
    expect(html).toContain('已在第 2 步中断');

    const stoppedStatus = effectiveWorkerStreamStatus('running', 'stopped');
    const stoppedRows = discloseSteps(
      groupThreadEvents(
        workerChiefStream(stepsEndingInThinking, stoppedStatus).map((item, i) => ({ item, i })),
      ),
      'steps',
      stoppedStatus,
    );
    const stoppedTrace = stoppedRows.find(({ item }) => item.kind === 'step-group');
    const stoppedHtml = renderWithProviders(
      createElement(MessageScrollerProvider, {
        children: createElement(MessageScroller, {
          children: createElement(ChiefStreamRow, { item: stoppedTrace!.item }),
        }),
      }),
    );
    expect(stoppedHtml).not.toContain('正在思考');
    expect(stoppedHtml).toContain('已在第 2 步中断');

    const doneStatus = effectiveWorkerStreamStatus('running', 'done');
    const doneRows = discloseSteps(
      groupThreadEvents(
        workerChiefStream(stepsEndingInThinking, doneStatus).map((item, i) => ({ item, i })),
      ),
      'steps',
      doneStatus,
    );
    const doneTrace = doneRows.find(({ item }) => item.kind === 'step-group');
    const doneHtml = renderWithProviders(
      createElement(MessageScrollerProvider, {
        children: createElement(MessageScroller, {
          children: createElement(ChiefStreamRow, { item: doneTrace!.item }),
        }),
      }),
    );
    expect(doneHtml).not.toContain('正在思考');
    expect(doneHtml).toContain('已执行 2 步');
    expect(doneHtml).toContain('思考记录');
  });

  test('OarStepTrace still renders 正在思考 only when traceState is running', () => {
    const runningHtml = renderWithProviders(
      createElement(OarStepTrace, {
        steps: stepsEndingInThinking,
        traceState: 'running',
      }),
    );
    expect(runningHtml).toContain('正在思考');
  });
});

describe('Defect 4 (qa-5435043dd48c): ArtifactPanel HTML srcdoc injects narrow-container table scroll containment', () => {
  test('designSrcdoc injects safe horizontal scroll containment and overflow affordance for tables', () => {
    const html =
      '<!doctype html><html><body><div class="card"><table><thead><tr><th>Col 1</th><th>Col 2</th><th>Col 3</th><th>Col 4</th></tr></thead><tbody><tr><td>A</td><td>B</td><td>C</td><td>D</td></tr></tbody></table></div></body></html>';
    const out = designSrcdoc(html);
    expect(out).toContain('data-cairn-preview-containment');
    expect(out).toContain('overflow-x:auto');
    expect(out).toContain('-webkit-overflow-scrolling:touch');
    expect(out).toContain('data-cairn-table-scroll');
    expect(out).toContain('data-overflow-right');
    const regexMatch = /!\/(\^rgba[^/]+)\/\.test\(bg\)/.exec(out);
    expect(regexMatch).not.toBeNull();
    const transparentRgba = new RegExp(regexMatch![1]!);
    expect(transparentRgba.test('rgba(0, 0, 0, 0)')).toBe(true);
    expect(transparentRgba.test('rgba(0,0,0,0.0)')).toBe(true);
    expect(transparentRgba.test('rgba(18, 18, 18, 0.5)')).toBe(false);
    expect(transparentRgba.test('rgb(18, 18, 18)')).toBe(false);
  });
});

describe('Defect 5 (qa-4325b7ddac59): FrequentModelsCard reserves a consistent thinking-effort column slot', () => {
  const sources: ModelSource[] = [
    {
      runtime: 'antigravity',
      installed: true,
      hostname: 'mac',
      machineId: 'm1',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
        {
          id: 'orchestrator-neon',
          name: 'Orchestrator (Neon)',
          thinkingLevels: [],
        },
      ],
    },
    {
      runtime: 'codebuddy',
      installed: true,
      hostname: 'mac',
      machineId: 'm1',
      models: [
        {
          id: 'hy4-flash',
          name: 'Hy4 flash',
          thinkingLevels: [],
        },
      ],
    },
  ];
  const models: TopModel[] = [
    { provider: 'antigravity', modelId: 'gemini-4-neon', thinkingLevel: 'high' },
    { provider: 'antigravity', modelId: 'orchestrator-neon', thinkingLevel: null },
    { provider: 'codebuddy', modelId: 'hy4-flash', thinkingLevel: null },
  ];

  test('every model row renders a reserved thinking-effort slot without adding select triggers to non-configurable models', () => {
    const html = renderWithProviders(
      createElement(FrequentModelsCard, {
        models,
        options: toModelOptions(sources),
        onChange: () => {},
      }),
    );
    const rows = html
      .split('data-testid="frequent-model-row"')
      .slice(1)
      .map((chunk) => `data-testid="frequent-model-row"${chunk}`);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toContain('data-slot="frequent-model-thinking-slot"');
    }
    expect(rows[0]).toContain('data-slot="select-trigger"');
    expect(rows[1]).not.toContain('data-slot="select-trigger"');
    expect(rows[1]).not.toMatch(/Fixed|不可调|Default/);
    expect(rows[2]).not.toContain('data-slot="select-trigger"');
    expect(rows[2]).not.toMatch(/Fixed|不可调|Default/);
  });
});
