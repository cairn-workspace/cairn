import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { SidebarProjectRow } from '../src/components/shell/sidebar-project.js';
import { TaskRow } from '../src/components/thread/task-row.js';
import { StatusChip } from '../src/components/ui/status-chip.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { TaskWord, TodoGlanceContext } from '../src/detail/segments.js';
import { TaskHoverCardBody } from '../src/detail/task-hover-card.js';
import type { Phase } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { taskStatus } from '../src/phase.js';

const EVERY_PHASE: Record<Phase, true> = {
  todo: true,
  queued: true,
  planning: true,
  confirm: true,
  building: true,
  needs_input: true,
  waiting_merge: true,
  done: true,
  failed: true,
  stopped: true,
  closed: true,
};
const PHASES = Object.keys(EVERY_PHASE) as Phase[];
const RUNNING_PHASES = PHASES.filter((phase) => taskStatus(phase).tone === 'running');
const TYPE_STEP = /^text-(caption|ui|body|title|code|reply|greeting|left|right|center|xs|sm|base)$/;

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/app']}>
        <I18nProvider initialLocale="zh">
          <TooltipProvider>{node}</TooltipProvider>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function inkOf(classes: string | undefined): string[] {
  return (classes ?? '')
    .split(/\s+/)
    .filter((token) => token.startsWith('text-') && !TYPE_STEP.test(token));
}

function glyphClass(html: string, after: string): string | undefined {
  const at = html.indexOf(after);
  if (at < 0) return undefined;
  return /<span data-glyph="[^"]*"[^>]*class="([^"]*)"/.exec(html.slice(at))?.[1];
}

function chipOf(phase: Phase) {
  const html = render(
    <TodoGlanceContext.Provider value={new Map([['t-1', { phase, title: 'Orb canary round 7' }]])}>
      <TaskWord todoId="t-1" label="Orb canary round 7" href="/app?task=t-1" />
    </TodoGlanceContext.Provider>,
  );
  return {
    glyph: inkOf(glyphClass(html, 'data-slot="task-mention"')),
    word: /data-slot="task-mention-status" class="([^"]*)"/.exec(html)?.[1],
  };
}

function hoverCardOf(phase: Phase) {
  const html = render(<TaskHoverCardBody label="Orb canary round 7" phase={phase} />);
  return {
    badge: /data-slot="task-ref-status" class="([^"]*)"/.exec(html)?.[1] ?? '',
    glyph: inkOf(glyphClass(html, 'data-slot="task-ref-status"')),
  };
}

function headInk(phase: Phase): string[] {
  const html = render(
    <StatusChip tone={taskStatus(phase).tone} variant="inline">
      {taskStatus(phase).word}
    </StatusChip>,
  );
  return inkOf(/data-tone="[^"]*" class="([^"]*)"/.exec(html)?.[1]);
}

describe('a running task reads in one colour on every surface', () => {
  test.each(RUNNING_PHASES)('%s: chat chip, hover card, task list, task head and sidebar all use the running ink', (phase) => {
    const chip = chipOf(phase);
    expect(chip.glyph).toEqual(['text-running']);
    expect(inkOf(chip.word)).toEqual(['text-running']);

    const card = hoverCardOf(phase);
    expect(card.badge.split(/\s+/)).toEqual(expect.arrayContaining(['bg-tint-running', 'text-running']));
    expect(card.glyph).toEqual(['text-running']);

    expect(headInk(phase)).toEqual(['text-running']);

    const row = render(
      <TaskRow title="Orb canary round 7" glyph="working" word="运行中" what="" where={null} age="20m" waiting={false} />,
    );
    expect(inkOf(glyphClass(row, 'data-slot="task-status-icon"'))).toEqual(['text-running']);

    const sidebar = render(<SidebarProjectRow name="Credential relay" working />);
    expect(inkOf(glyphClass(sidebar, 'data-slot="running-spinner"'))).toEqual(['text-running']);
  });

  test.each(PHASES)('%s: the chat chip glyph, its status word and the task head share one ink', (phase) => {
    const chip = chipOf(phase);
    const head = headInk(phase);
    expect(chip.glyph).toEqual(head);
    if (chip.word !== undefined) expect(inkOf(chip.word)).toEqual(head);
  });

  test('no web source paints a task status with the blue working tint', () => {
    const root = resolve(import.meta.dirname, '../src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(entry.name) && readFileSync(path, 'utf8').includes('tint-working')) {
          offenders.push(path.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(offenders.filter((path) => path !== 'design/design-doc.ts')).toEqual([]);
  });
});
