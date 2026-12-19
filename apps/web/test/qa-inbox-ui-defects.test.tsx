import type { ModelSource, StreamRecord, TopModel } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import { LiveDataContext } from '../src/api/provider.js';
import { designSrcdoc } from '../src/board/artifact/srcdoc.js';
import { TasksScheduleList } from '../src/board/tasks-schedule-list.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { chooseSelectionPopupSide } from '../src/coordinator/selection-reply-model.js';
import { discloseSteps, groupThreadEvents } from '../src/coordinator/thread-activity.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { ScheduleRecord } from '../src/types/records.js';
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
        bounds: { top: 0, bottom: 900 },
      }),
    ).toBe('top');

    expect(
      choose!({
        selectionRect: { top: 224, bottom: 244 },
        firstLineRect: { top: 200, bottom: 220 },
        popupHeight: 44,
        bounds: { top: 0, bottom: 900 },
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 224, bottom: 244 },
        firstLineRect: { top: 200, bottom: 220 },
        popupHeight: 84,
        bounds: { top: 0, bottom: 900 },
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 32, bottom: 52 },
        firstLineRect: { top: 32, bottom: 52 },
        popupHeight: 44,
        bounds: { top: 0, bottom: 900 },
      }),
    ).toBe('bottom');

    expect(
      choose!({
        selectionRect: { top: 845, bottom: 865 },
        firstLineRect: { top: 820, bottom: 840 },
        popupHeight: 44,
        bounds: { top: 0, bottom: 900 },
      }),
    ).toBe('top');
  });

  test('a quote box opened on the last lines above the composer goes up instead of covering the composer', () => {
    const nearComposer = {
      selectionRect: { top: 700, bottom: 720 },
      firstLineRect: { top: 640, bottom: 660 },
      popupHeight: 84,
    };
    expect(chooseSelectionPopupSide({ ...nearComposer, bounds: { top: 0, bottom: 900 } })).toBe('bottom');
    expect(chooseSelectionPopupSide({ ...nearComposer, bounds: { top: 48, bottom: 790 } })).toBe('top');
  });

  test('a quote box on line 2 that ends above the composer stays below even close to the conversation edge', () => {
    expect(
      chooseSelectionPopupSide({
        selectionRect: { top: 728, bottom: 746 },
        firstLineRect: { top: 706, bottom: 722 },
        popupHeight: 56,
        bounds: { top: 42, bottom: 815 },
        sideOffset: 6,
        collisionPadding: 12,
      }),
    ).toBe('bottom');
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

  function createContainmentDom(options: { rootAttrs?: Record<string, string>; innerWidth?: number } = {}) {
    class MockText {
      readonly nodeType = 3;
      parentElement: MockEl | null = null;
      textContent: string;
      constructor(text: string) {
        this.textContent = text;
      }
    }

    class MockEl {
      readonly nodeType = 1;
      readonly tagName: string;
      parentElement: MockEl | null = null;
      readonly childNodes: Array<MockEl | MockText> = [];
      readonly attributes = new Map<string, string>();
      readonly styleProps = new Map<string, string>();
      readonly listeners = new Map<string, Array<() => void>>();
      computedStyle: { overflowX: string; backgroundColor: string; display: string } = {
        overflowX: "visible",
        backgroundColor: "rgba(0, 0, 0, 0)",
        display: "block",
      };
      scrollWidth = 0;
      clientWidth = 0;
      scrollLeft = 0;
      textContent = "";
      rows: Array<{ cells: unknown[] }> = [];
      readonly style = {
        overflowX: "",
        setProperty: (key: string, value: string) => {
          this.styleProps.set(key, value);
        },
        getPropertyValue: (key: string) => this.styleProps.get(key) ?? "",
      };

      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }

      get children(): MockEl[] {
        return this.childNodes.filter((n): n is MockEl => n instanceof MockEl);
      }

      get isConnected(): boolean {
        let cur: MockEl | null = this;
        while (cur) {
          if (cur === root) return true;
          cur = cur.parentElement;
        }
        return false;
      }

      setAttribute(name: string, value: string) {
        this.attributes.set(name, value);
      }

      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
      }

      hasAttribute(name: string): boolean {
        return this.attributes.has(name);
      }

      detach(child: MockEl | MockText) {
        if (!child.parentElement) return;
        const siblings = child.parentElement.childNodes;
        const idx = siblings.indexOf(child);
        if (idx >= 0) siblings.splice(idx, 1);
        child.parentElement = null;
      }

      appendChild<T extends MockEl | MockText>(child: T): T {
        this.detach(child);
        this.childNodes.push(child);
        child.parentElement = this;
        return child;
      }

      insertBefore<T extends MockEl | MockText>(child: T, ref: MockEl | MockText | null): T {
        this.detach(child);
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
        child.parentElement = this;
        return child;
      }

      contains(other: MockEl | MockText | null): boolean {
        let cur: MockEl | MockText | null = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }

      matches(selector: string): boolean {
        return selector.split(",").some((part) => {
          const trimmed = part.trim();
          const attrMatch = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(trimmed);
          if (attrMatch) {
            const key = attrMatch[1]!;
            const val = attrMatch[2];
            if (val === undefined) return this.attributes.has(key);
            return this.attributes.get(key) === val;
          }
          return this.tagName === trimmed.toUpperCase();
        });
      }

      closest(selector: string): MockEl | null {
        let cur: MockEl | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }

      addEventListener(type: string, fn: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }

      dispatch(type: string) {
        for (const fn of this.listeners.get(type) ?? []) fn();
      }

      querySelectorAll(selector: string): MockEl[] {
        const out: MockEl[] = [];
        const walk = (node: MockEl) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
    }

    const root = new MockEl("html");
    for (const [k, v] of Object.entries(options.rootAttrs ?? {})) {
      root.setAttribute(k, v);
    }
    const body = new MockEl("body");
    root.appendChild(body);
    const doc = {
      documentElement: root,
      body,
      createElement: (tag: string) => new MockEl(tag),
      querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    };
    const win = {
      innerWidth: options.innerWidth ?? 390,
      addEventListener: () => {},
    };
    const getComputedStyle = (el: MockEl) => ({
      overflowX: el.style.overflowX || el.computedStyle.overflowX,
      backgroundColor: el.computedStyle.backgroundColor,
      display: el.computedStyle.display,
    });
    const runContainment = (html: string) => {
      const out = designSrcdoc(html);
      const match = /<script data-cairn-preview-containment>([\s\S]*?)<\/script>/.exec(out);
      expect(match).not.toBeNull();
      const runner = new Function(
        "window",
        "document",
        "getComputedStyle",
        "ResizeObserver",
        "MutationObserver",
        match![1]!,
      );
      runner(win, doc, getComputedStyle, undefined, undefined);
    };
    return { root, body, MockEl, MockText, doc, runContainment };
  }

  test("attaches [data-cairn-table-scroll] edge-fade and scroll hint to pre-wrapped overflow-x:auto tables without double-wrapping", () => {
    const html =
      '<!doctype html><html><body><div class="card-box"><div style="overflow-x:auto"><table class="diag-table"><thead><tr><th>C1</th><th>C2</th><th>C3</th><th>C4</th></tr></thead></table></div></div></body></html>';
    const { body, MockEl, MockText, doc, runContainment } = createContainmentDom({ innerWidth: 390 });
    const card = new MockEl("div");
    card.computedStyle.backgroundColor = "rgb(31, 31, 31)";
    const preWrap = new MockEl("div");
    preWrap.setAttribute("class", "table-scroll");
    preWrap.computedStyle.overflowX = "auto";
    preWrap.scrollWidth = 683;
    preWrap.clientWidth = 442;
    const table = new MockEl("table");
    table.rows = [{ cells: [1, 2, 3, 4] }];
    preWrap.appendChild(new MockText("\n  "));
    preWrap.appendChild(table);
    card.appendChild(preWrap);
    body.appendChild(card);

    runContainment(html);

    const wraps = doc.querySelectorAll("[data-cairn-table-scroll]");
    const scrollers = doc.querySelectorAll("[data-cairn-table-scroller]");
    const hints = doc.querySelectorAll("[data-cairn-table-hint]");
    expect(wraps).toHaveLength(1);
    expect(scrollers).toHaveLength(1);
    expect(hints).toHaveLength(1);
    expect(scrollers[0]).toBe(preWrap);
    expect(table.parentElement).toBe(preWrap);
    expect(preWrap.parentElement).toBe(wraps[0]);
    expect(preWrap.getAttribute("tabindex")).toBe("0");
    expect(wraps[0]!.getAttribute("data-overflow-right")).toBe("true");
    expect(wraps[0]!.getAttribute("data-overflow-left")).toBe("false");
    expect(wraps[0]!.getAttribute("data-scrolled")).toBe("false");
    expect(wraps[0]!.style.getPropertyValue("--cairn-scroll-edge")).toBe("rgb(31, 31, 31)");
    expect(hints[0]!.textContent).toBe("↔");

    preWrap.scrollLeft = 100;
    preWrap.dispatch("scroll");
    expect(wraps[0]!.getAttribute("data-overflow-left")).toBe("true");
    expect(wraps[0]!.getAttribute("data-overflow-right")).toBe("true");
    expect(wraps[0]!.getAttribute("data-scrolled")).toBe("true");

    preWrap.scrollLeft = 241;
    preWrap.dispatch("scroll");
    expect(wraps[0]!.getAttribute("data-overflow-left")).toBe("true");
    expect(wraps[0]!.getAttribute("data-overflow-right")).toBe("false");
  });

  test("reuses a scrollable ancestor through a single inner table wrapper, wraps only the table inside mixed scrollable sections, and skips slide decks", () => {
    const html = "<!doctype html><html><body><table></table></body></html>";
    const { body, MockEl, doc, runContainment } = createContainmentDom({ innerWidth: 390 });

    const outerScroll = new MockEl("div");
    outerScroll.computedStyle.overflowX = "auto";
    outerScroll.scrollWidth = 620;
    outerScroll.clientWidth = 340;
    const innerBox = new MockEl("div");
    const nestedTable = new MockEl("table");
    nestedTable.rows = [{ cells: [1, 2, 3] }];
    innerBox.appendChild(nestedTable);
    outerScroll.appendChild(innerBox);
    body.appendChild(outerScroll);

    const mixedSection = new MockEl("section");
    mixedSection.computedStyle.overflowX = "auto";
    const heading = new MockEl("h2");
    const mixedTable = new MockEl("table");
    mixedTable.rows = [{ cells: [1, 2, 3, 4] }];
    mixedSection.appendChild(heading);
    mixedSection.appendChild(mixedTable);
    body.appendChild(mixedSection);

    const deck = new MockEl("div");
    deck.setAttribute("data-cairn-deck", "");
    const deckScroll = new MockEl("div");
    deckScroll.computedStyle.overflowX = "auto";
    const deckTable = new MockEl("table");
    deckTable.rows = [{ cells: [1, 2, 3] }];
    deckScroll.appendChild(deckTable);
    deck.appendChild(deckScroll);
    body.appendChild(deck);

    runContainment(html);

    expect(outerScroll.hasAttribute("data-cairn-table-scroller")).toBe(true);
    expect(outerScroll.parentElement?.hasAttribute("data-cairn-table-scroll")).toBe(true);
    expect(outerScroll.parentElement?.getAttribute("data-overflow-right")).toBe("true");
    expect(nestedTable.parentElement).toBe(innerBox);

    expect(mixedSection.hasAttribute("data-cairn-table-scroller")).toBe(false);
    expect(heading.closest("[data-cairn-table-scroll]")).toBeNull();
    expect(mixedTable.closest("[data-cairn-table-scroll]")?.parentElement).toBe(mixedSection);

    expect(deckTable.closest("[data-cairn-table-scroll]")).toBeNull();
    expect(doc.querySelectorAll("[data-cairn-table-scroll]")).toHaveLength(2);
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

  test('every model row renders a reserved thinking-effort slot; a model without levels says who sets them instead of a select', () => {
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
    expect(rows[1]).toContain('强度由 Antigravity 决定');
    expect(rows[2]).not.toContain('data-slot="select-trigger"');
    expect(rows[2]).toContain('强度由 CodeBuddy 决定');
  });
});
