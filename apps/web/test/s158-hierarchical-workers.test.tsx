import type { OarSession } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  extractNativeSubagents,
  groupHelpersByParent,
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

  it('groups helpers by parentSessionId and renders 共享/独立 sub-rows with completed folding', () => {
    const sharedHelper = makeHelper({ id: 'h-1', runtime: 'codex', workspaceMode: 'shared', status: 'active' });
    const ownHelper = makeHelper({ id: 'h-2', runtime: 'claude', workspaceMode: 'own', status: 'active' });
    const doneHelper = makeHelper({ id: 'h-3', runtime: 'pi', workspaceMode: 'own', status: 'completed' });

    const grouped = groupHelpersByParent([sharedHelper, ownHelper, doneHelper]);
    expect(grouped.get('worker-1')?.length).toBe(3);
    expect(helperWorkspaceModeLabelKey('shared')).toBe('共享');
    expect(helperWorkspaceModeLabelKey('own')).toBe('独立');

    const html = renderZh(
      createElement(HelperSubRows, {
        helpers: [sharedHelper, ownHelper, doneHelper],
        now: 1_700_000_120_000,
        defaultOpen: true,
      }),
    );
    expect(html).toContain('助手 3');
    expect(html).toContain('共享');
    expect(html).toContain('独立');
    expect(html).toContain('已完成 1');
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
        onStopHelper: () => {},
      }),
    );
    expect(html).toContain('data-testid="worker-helpers-section"');
    expect(html).toContain('data-testid="worker-native-subagents-section"');
    expect(html).toContain('内置子智能体');
    expect(html).toContain('只读');
    expect(html).toContain('内置子智能体未拆分');
    expect(html).toContain('Explore');
  });

  it('E5 & E6: shows single-helper stop only for active helpers and omits stop once interrupted', () => {
    const activeHtml = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-run', status: 'active' })],
        nativeSubagents: [],
        defaultOpen: true,
        onStopHelper: () => {},
      }),
    );
    expect(activeHtml).toContain('data-testid="worker-helper-stop"');

    const stoppedHtml = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-stopped', status: 'interrupted' })],
        nativeSubagents: [],
        defaultOpen: true,
        onStopHelper: () => {},
      }),
    );
    expect(stoppedHtml).not.toContain('data-testid="worker-helper-stop"');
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

  it('E25: failed helper exposes continue only and never renders fork or retry-from-step', () => {
    const html = renderZh(
      createElement(WorkerHelpersBar, {
        helpers: [makeHelper({ id: 'h-fail', status: 'failed' })],
        nativeSubagents: [],
        defaultOpen: true,
        onOpenHelper: () => {},
      }),
    );
    expect(html).toContain('data-testid="worker-helper-continue"');
    expect(html).toContain('继续');
    expect(html).not.toContain('从某一步重试');
    expect(html).not.toContain('forkHelper');
    expect(html).not.toContain('fork_helper');
  });
});
