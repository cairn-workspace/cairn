import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PHASE_VALUES, todoSectionSchema } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { projectStatuses } from '../src/board/sidebar-projects.js';
import { STATUS_WORDS } from '../src/board/status-words.js';
import { headStatusOf } from '../src/board/task-stream-view.js';
import {
  glyphOf,
  questionRowCopy,
  type TaskEntry,
  taskRowCopy,
} from '../src/board/tasks-sections.js';
import { TaskRow } from '../src/components/thread/task-row.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { type TodoGlance, TaskWord, TodoGlanceContext } from '../src/detail/segments.js';
import { TaskHoverCardBody } from '../src/detail/task-hover-card.js';
import type { Phase, TodoRecord } from '../src/fixtures/records.js';
import { EN } from '../src/i18n/en.js';
import type { Locale } from '../src/i18n/locale.js';
import { I18nProvider } from '../src/i18n/provider.js';

const CASES = [
  { phase: 'building', stream: 'running', zh: '运行中', en: 'Running' },
  { phase: 'queued', stream: null, zh: '排队中', en: 'Queued' },
] as const;

function render(node: ReactNode, locale: Locale = 'zh'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/app']}>
        <I18nProvider initialLocale={locale}>
          <TooltipProvider>{node}</TooltipProvider>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const textOf = (html: string | undefined) => (html ?? '').replace(/<[^>]+>/g, '').trim();
const todoOf = (phase: Phase) =>
  ({ id: 't-1', title: 'Orb canary round 7', owner: 'owner', projectId: 'p-1', phase }) as TodoRecord;

function chipWord(phase: Phase, locale: Locale, merge?: TodoGlance['merge']): string {
  const html = render(
    <TodoGlanceContext.Provider
      value={new Map([['t-1', { phase, title: 'Orb canary round 7', ...(merge ? { merge } : {}) }]])}
    >
      <TaskWord todoId="t-1" label="Orb canary round 7" href="/app?task=t-1" />
    </TodoGlanceContext.Provider>,
    locale,
  );
  const glyph = /data-glyph="[^"]*" role="img" aria-label="([^"]*)"/.exec(html)?.[1];
  const shown = /data-slot="task-mention-status"[^>]*>(.*?)<\/span>/.exec(html)?.[1];
  return shown !== undefined ? textOf(shown) : (glyph ?? '');
}

function cardWord(phase: Phase, locale: Locale): string {
  const html = render(<TaskHoverCardBody label="Orb canary round 7" phase={phase} />, locale);
  const at = html.indexOf('data-slot="task-ref-status"');
  return /<span class="(?:shimmer-text )?truncate leading-none">([^<]*)/.exec(html.slice(at))?.[1] ?? '';
}

function listMarkInk(entry: TaskEntry): string | undefined {
  const html = render(
    <TaskRow title="Orb canary round 7" glyph={glyphOf(entry)} word="" what="" where={null} age="20m" waiting={false} />,
  );
  const at = html.indexOf('data-slot="task-status-icon"');
  return /<span data-glyph="[^"]*"[^>]*class="([^"]*)"/.exec(html.slice(at))?.[1];
}

describe('a running task reads 运行中 and a task not yet on a runner reads 排队中', () => {
  test.each(CASES)('$phase: the chat chip, its hover card and the task head say $zh / $en', ({ phase, stream, zh, en }) => {
    for (const [locale, word] of [
      ['zh', zh],
      ['en', en],
    ] as const) {
      expect(chipWord(phase, locale)).toBe(word);
      expect(cardWord(phase, locale)).toBe(word);
    }
    const head = headStatusOf(todoOf(phase), stream, false);
    expect(head?.label).toBe(zh);
    expect(EN[zh]).toBe(en);
  });

  test('a queued task keeps the grey mark in the task list and does not light its project as running', () => {
    const running: TaskEntry = { todo: todoOf('building'), section: 'working' };
    const queued: TaskEntry = { todo: todoOf('queued'), section: 'working' };
    expect(listMarkInk(running)).toContain('text-running');
    expect(listMarkInk(queued)).not.toContain('text-running');
    expect(projectStatuses({ entries: [running], questions: [] }).get('p-1')?.kind).toBe('working');
    expect(projectStatuses({ entries: [queued], questions: [] }).get('p-1')).toBeUndefined();
  });
});

describe('every task state word comes from STATUS_WORDS', () => {
  const words = new Set<string>(Object.values(STATUS_WORDS));
  const streams = [null, 'running', 'waiting_merge', 'done', 'failed', 'cancelled', 'limited'] as const;

  test.each(PHASE_VALUES)('%s: the chat chip, its hover card and the task head', (phase) => {
    expect(words).toContain(chipWord(phase, 'zh'));
    expect(words).toContain(cardWord(phase, 'zh'));
    for (const stream of streams) {
      const head = headStatusOf(todoOf(phase), stream, false);
      if (head !== null) expect(words).toContain(head.label);
    }
  });

  test('a chip on a task being merged or queued to merge', () => {
    expect(words).toContain(chipWord('waiting_merge', 'zh', { state: 'merging' }));
    expect(words).toContain(chipWord('waiting_merge', 'zh', { state: 'queued', ahead: 0 }));
  });

  test.each(todoSectionSchema.options)('a %s row in the task panel and the sidebar', (section) => {
    for (const phase of PHASE_VALUES) {
      expect(words, `${section}/${phase}`).toContain(taskRowCopy({ todo: todoOf(phase), section }).word);
    }
    expect(words).toContain(questionRowCopy().word);
  });

  test('a running row reads 运行中 and a queued row 排队中', () => {
    expect(taskRowCopy({ todo: todoOf('building'), section: 'working' }).word).toBe(STATUS_WORDS.running);
    expect(taskRowCopy({ todo: todoOf('queued'), section: 'working' }).word).toBe(STATUS_WORDS.queued);
  });

  test('no shared dictionary or server text carries a task-state word CONTEXT.md lists under Avoid', () => {
    const root = join(import.meta.dirname, '..', '..', '..');
    const avoid = readFileSync(join(root, 'CONTEXT.md'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('| task '))
      .flatMap((line) => [...(line.split('|').at(-2) ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ''));
    expect(avoid).toContain('执行中');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : /\.tsx?$/.test(name) ? [path] : [];
      });
    const hits = ['packages/shared/src', 'apps/server/src'].flatMap((dir) =>
      walk(join(root, dir)).flatMap((path) => {
        const text = readFileSync(path, 'utf8');
        return avoid.filter((term) => text.includes(term)).map((term) => `${path.slice(root.length + 1)}: ${term}`);
      }),
    );
    expect(hits).toEqual([]);
  });
});
