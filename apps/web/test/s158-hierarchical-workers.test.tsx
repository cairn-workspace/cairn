import { EMPTY_STREAM_SUMMARY, foldStreamSummary } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { nativeSubagentsOf } from '../src/oar/helper-sessions.js';
import { WorkerHelpersBar } from '../src/oar/worker-helpers-bar.js';

function renderZh(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: node,
    }),
  );
}

describe('worker native subagents bar', () => {
  it('renders nothing when the task has no native subagents', () => {
    const barHtml = renderZh(createElement(WorkerHelpersBar, { nativeSubagents: [] }));
    expect(barHtml).toBe('');
  });

  it('lists read-only 内置子智能体 derived from agentPath', () => {
    const summary = foldStreamSummary(EMPTY_STREAM_SUMMARY, [
      {
        globalSeq: 1,
        at: 1_700_000_010_000,
        kind: 'tool',
        payload: { name: 'grep', callId: 'c1', agentPath: ['Explore'] },
      },
    ]);
    const nativeSubagents = nativeSubagentsOf(summary.subagentPaths);
    expect(nativeSubagents).toHaveLength(1);
    expect(nativeSubagents[0]?.agentPath).toEqual(['Explore']);

    const html = renderZh(
      createElement(WorkerHelpersBar, { nativeSubagents, defaultOpen: true }),
    );
    expect(html).toContain('data-testid="worker-native-subagents-section"');
    expect(html).toContain('内置子智能体');
    expect(html).toContain('只读');
    expect(html).toContain('内置子智能体未拆分');
    expect(html).toContain('Explore');
  });
});
