import type { OarSession } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  extractNativeSubagents,
  groupHelpersByParent,
  helperCheckCounts,
  helperCheckOf,
  helperStatusLabelKey,
  helperWorkspaceModeLabelKey,
} from '../src/oar/helper-sessions.js';
import { HelperSubRows } from '../src/oar/helper-sub-rows.js';
import { RuntimeBrandIcon, runtimeBrandIconUri } from '../src/oar/runtime-brand-icon.js';
import type { OarStreamDisplayItem } from '../src/oar/stream-model.js';
import { WorkerHelpersBar } from '../src/oar/worker-helpers-bar.js';

function makeHelper(overrides: Partial<OarSession> & Pick<OarSession, 'id'>): OarSession {
  return {
    teamId: 'team-1',
    kind: 'helper',
    runtime: 'codex',
    runtimeSessionId: null,
    machineId: 'machine-1',
    parentSessionId: 'worker-1',
    workspaceMode: 'shared',
    sharedWrite: false,
    queuedAt: null,
    status: 'active',
    runEpoch: 1,
    nextGlobalSeq: 1,
    epochCursors: {},
    checkpointEveryRecords: 1000,
    disposeAfterIdleMs: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    closedAt: null,
    ...overrides,
  };
}

function renderZh(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: node,
    }),
  );
}

const visibleText = (html: string) => html.replace(/<[^>]*>/g, ' ');
const helperIdsInOrder = (html: string) =>
  [...html.matchAll(/data-helper-id="([^"]+)"/g)].map((match) => match[1]);

describe('s158 P4 hierarchical workers UI', () => {
  it('renders offline brand icons from @botiverse/oar/brands and monochrome initial fallback for ACP', () => {
    const claudeUri = runtimeBrandIconUri('claude', 'light');
    expect(claudeUri).toMatch(/^data:image\/svg\+xml,/);

    const knownHtml = renderZh(createElement(RuntimeBrandIcon, { runtime: 'claude', theme: 'light' }));
    expect(knownHtml).toContain('data-slot="runtime-brand-icon"');
    expect(knownHtml).toContain('data-runtime="claude"');
    expect(knownHtml).toContain('data:image/svg+xml,');

    const fallbackHtml = renderZh(createElement(RuntimeBrandIcon, { runtime: 'acp', theme: 'dark' }));
    expect(fallbackHtml).toContain('data-fallback="initial"');
    expect(fallbackHtml).toContain('>A<');
  });

  it('groups helpers by parentSessionId and lists them as one flat check list, completed ones last', () => {
    const doneHelper = makeHelper({ id: 'h-3', runtime: 'pi', workspaceMode: 'own', status: 'completed' });
    const sharedHelper = makeHelper({ id: 'h-1', runtime: 'codex', workspaceMode: 'shared', status: 'active' });
    const failedHelper = makeHelper({ id: 'h-4', runtime: 'opencode', status: 'failed' });
    const askingHelper = makeHelper({ id: 'h-5', runtime: 'claude', status: 'waiting_question' });

    const grouped = groupHelpersByParent([doneHelper, sharedHelper, failedHelper, askingHelper]);
    expect(grouped.get('worker-1')?.length).toBe(4);
    expect(helperWorkspaceModeLabelKey('shared')).toBe('共享');
    expect(helperWorkspaceModeLabelKey('own')).toBe('独立');

    const html = renderZh(
      createElement(HelperSubRows, {
        helpers: [doneHelper, sharedHelper, failedHelper, askingHelper],
        now: 1_700_000_120_000,
        defaultOpen: true,
      }),
    );
    expect(html).toContain('助手 4');
    expect(html).not.toContain('task-helper-completed-toggle');
    expect(html).not.toContain('已完成 1');
    expect(helperIdsInOrder(html)).toEqual(['h-5', 'h-4', 'h-1', 'h-3']);
    expect(visibleText(html)).not.toMatch(/共享|独立/);
    expect(html).toContain('aria-label="Codex · 共享 · 运行中"');
  });

  it('maps every helper status onto one check glyph and tone', () => {
    const check = (status: OarSession['status'], queuedAt: number | null = null) =>
      helperCheckOf({ status, queuedAt });
    expect(check('active')).toEqual({ glyph: 'working', tone: 'quiet' });
    expect(check('opening')).toEqual({ glyph: 'working', tone: 'quiet' });
    expect(check('opening', 1)).toEqual({ glyph: 'queued', tone: 'quiet' });
    expect(check('waiting_question')).toEqual({ glyph: 'attention', tone: 'waiting' });
    expect(check('needs_attention')).toEqual({ glyph: 'attention', tone: 'waiting' });
    expect(check('failed')).toEqual({ glyph: 'failed', tone: 'failed' });
    expect(check('completed')).toEqual({ glyph: 'done', tone: 'settled' });
    expect(check('interrupted')).toEqual({ glyph: 'closed', tone: 'settled' });
    expect(check('rate_limited')).toEqual({ glyph: 'queued', tone: 'quiet' });
  });

  it('summarises a collapsed list as one count per glyph, needs-you first', () => {
    const counts = helperCheckCounts([
      makeHelper({ id: 'a', status: 'completed' }),
      makeHelper({ id: 'b', status: 'active' }),
      makeHelper({ id: 'c', status: 'active' }),
      makeHelper({ id: 'd', status: 'waiting_approval' }),
    ]);
    expect(counts).toEqual([
      { glyph: 'attention', tone: 'waiting', count: 1 },
      { glyph: 'working', tone: 'quiet', count: 2 },
      { glyph: 'done', tone: 'settled', count: 1 },
    ]);
  });

  it('E21: omits helper sub-rows and worker helpers bar when a task has no helpers or native subagents', () => {
    const subRowsHtml = renderZh(
      createElement(HelperSubRows, {
        helpers: [],
        now: 1_700_000_120_000,
      }),
    );
    expect(subRowsHtml).toBe('');

    const barHtml = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [],
        nativeSubagents: [],
      }),
    );
    expect(barHtml).toBe('');
  });

  it('E20: separates 助手 and read-only 内置子智能体 derived from agentPath', () => {
    const items: OarStreamDisplayItem[] = [
      {
        id: 'rec-1',
        kind: 'tool',
        sessionId: 'worker-1',
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1_700_000_010_000,
        title: 'grep',
        text: 'Searching files',
        status: 'ok',
        messageId: null,
        agentPath: ['Explore'],
        spanId: null,
        payload: {},
        callId: 'c1',
        name: 'grep',
        input: {},
        output: {},
        isError: false,
      },
    ];
    const nativeSubagents = extractNativeSubagents(items);
    expect(nativeSubagents).toHaveLength(1);
    expect(nativeSubagents[0]?.agentPath).toEqual(['Explore']);

    const html = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-active', runtime: 'codex', workspaceMode: 'shared', status: 'active' })],
        nativeSubagents,
        defaultOpen: true,
      }),
    );
    expect(html).toContain('data-testid="worker-helpers-section"');
    expect(html).toContain('data-testid="worker-native-subagents-section"');
    expect(html).toContain('Explore');
    expect(visibleText(html).match(/只读/g) ?? []).toHaveLength(0);
    expect(html).toContain('aria-label="只读，用量未单独拆分"');
  });

  it('draws the worker helpers block as rows above the composer, not a card', () => {
    const html = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-active' })],
        nativeSubagents: [],
        defaultOpen: true,
      }),
    );
    const bar = /<div[^>]*data-testid="worker-helpers-bar"[^>]*>/.exec(html)?.[0] ?? '';
    expect(bar).not.toMatch(/\bborder\b|bg-card|radius-card/);
  });

  it('E5 & E6: the helpers block carries no stop of its own; the opened helper stops from its composer', () => {
    const html = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-run', status: 'active' })],
        nativeSubagents: [],
        defaultOpen: true,
      }),
    );
    expect(html).not.toContain('worker-helper-stop');
    expect(html).not.toContain('停止');
  });

  it('E12: represents helper waiting_question under parent task status without leaking standalone questions', () => {
    const waitingHelper = makeHelper({ id: 'h-q', status: 'waiting_question' });
    expect(helperStatusLabelKey(waitingHelper)).toBe('需要处理');

    const html = renderZh(
      createElement(HelperSubRows, {
        helpers: [waitingHelper],
        now: 1_700_000_120_000,
        defaultOpen: true,
      }),
    );
    expect(html).toContain('需要处理');
    expect(html).toContain('data-helper-id="h-q"');
  });

  it('E25: a failed helper opens like any other row and never offers fork or retry-from-step', () => {
    const html = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-fail', status: 'failed' })],
        nativeSubagents: [],
        defaultOpen: true,
        onOpenHelper: () => {},
      }),
    );
    expect(html).toContain('data-helper-id="h-fail"');
    expect(html).toContain('data-glyph="failed"');
    expect(html).not.toContain('worker-helper-continue');
    expect(html).not.toContain('从某一步重试');
    expect(html).not.toContain('forkHelper');
    expect(html).not.toContain('fork_helper');
  });
});
