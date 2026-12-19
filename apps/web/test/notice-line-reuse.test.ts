import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

const SRC = resolve(import.meta.dirname, '../src');
const SHARED = 'components/chat/notice-line.tsx';
const ROW_DIRS = ['detail', 'components/chat'];
const ROW_FILE = /^chief\/[\w-]*rows?\.tsx$/;
const FAIL_TONE = /--fail-fg|--destructive|text-destructive|chat-para--fail/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx$/.test(entry.name) ? [relative(SRC, path)] : [];
  });
}

function offenders(): string[] {
  return sources(SRC).filter((file) => {
    if (file === SHARED) return false;
    const code = readFileSync(join(SRC, file), 'utf8');
    if (!/<CircleAlert\b/.test(code)) return false;
    const marker = /components\/ui\/marker\.js|['"]\.\/marker\.js['"]/.test(code);
    const row = ROW_DIRS.some((dir) => file.startsWith(`${dir}/`)) || ROW_FILE.test(file);
    return marker || (row && FAIL_TONE.test(code));
  });
}

test('C32: a failure row in a conversation is drawn only by NoticeLine', () => {
  expect(
    offenders(),
    `C32: these files draw their own failure row; render NoticeLine from src/${SHARED} instead`,
  ).toEqual([]);
});

test('C32: no file hand-rolls BlockedTyping or TaskBlockedRow outside NoticeLine', () => {
  const customBlocked = sources(SRC).filter((file) => {
    const code = readFileSync(join(SRC, file), 'utf8');
    return /\b(?:BlockedTyping|TaskBlockedRow)\b/.test(code);
  });
  expect(
    customBlocked,
    `C32: these files hand-roll blocked queue rows; render NoticeLine from src/${SHARED} instead`,
  ).toEqual([]);
});

test('Stopped. No task was created. and stopped-with-task render with the same separator marker as Not finished', () => {
  const renderRow = (item: Parameters<typeof ChiefStreamRow>[0]['item']) =>
    renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: 'en',
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, {
              children: createElement(ChiefStreamRow, {
                item,
              }),
            }),
          }),
        }),
      }),
      }),
    );

  const errorHtml = renderRow({ kind: 'error', text: 'Request failed', id: 'e1' });
  const stoppedEmptyHtml = renderRow({ kind: 'stopped', todos: [], id: 's1' });
  const stoppedTaskHtml = renderRow({
    kind: 'stopped',
    todos: [{ id: 'todo-1', seq: 1, title: 'Audit notices' }],
    id: 's2',
  });

  expect(errorHtml).toContain('data-slot="marker"');
  expect(errorHtml).toContain('data-variant="separator"');

  for (const html of [stoppedEmptyHtml, stoppedTaskHtml]) {
    expect(html).toContain('data-testid="chief-stopped"');
    expect(html).toContain('data-slot="marker"');
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('data-testid="failure-marker-label"');
    expect(html).not.toContain('font-reply');
  }
  expect(stoppedEmptyHtml).toContain('Stopped. No task was created.');
  expect(stoppedTaskHtml).toContain('Stopped. A task was already created before the stop:');
});

test('C32: blocked queue rows in Coordinator chat render with NoticeLine separator and quiet fix links', () => {
  const renderChief = (
    item: Parameters<typeof ChiefStreamRow>[0]['item'],
    locale: 'zh' | 'en' = 'zh',
  ) =>
    renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: locale,
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, {
              children: createElement(ChiefStreamRow, { item }),
            }),
          }),
        }),
      }),
      }),
    );

  const serverUpdatingHtml = renderChief({
    kind: 'streaming',
    label: '排队中：Cairn 正在更新，手头的任务做完后自动开始',
    blocked: true,
    blockedKind: 'server-updating',
  });
  const claudeOutItem: Parameters<typeof ChiefStreamRow>[0]['item'] = {
    kind: 'streaming',
    label: '排队中：团队暂无可用的 Claude 订阅——在终端运行 claude setup-token，把 token 添加到「设置 → 模型」',
    blocked: true,
    blockedKind: 'claude-logged-out',
  };
  const claudeOutHtml = renderChief(claudeOutItem, 'zh');
  const claudeOutEnHtml = renderChief(claudeOutItem, 'en');

  for (const html of [serverUpdatingHtml, claudeOutHtml]) {
    expect(html).toContain('data-testid="queue-blocked"');
    expect(html).toContain('data-slot="marker"');
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('data-waiting=""');
    expect(html).toContain('data-testid="failure-marker-label"');
    expect(html).not.toContain('typing-dot');
    expect(html).not.toContain('data-testid="typing-dots"');
  }
  expect(serverUpdatingHtml).toContain('排队中：Cairn 正在更新，手头的任务做完后自动开始');
  expect(serverUpdatingHtml).not.toContain('data-testid="info-tip"');
  expect(claudeOutHtml).toContain('data-testid="failure-marker-label"');
  expect(claudeOutHtml).toContain('排队中：团队暂无可用的 Claude 订阅');
  expect(claudeOutHtml).not.toMatch(
    /data-testid="failure-marker-label"[^>]*>[^<]*claude setup-token/,
  );
  expect(claudeOutHtml).toContain('data-testid="info-tip"');
  expect(claudeOutHtml).toContain('aria-label="在终端运行 claude setup-token，把 token 添加到「设置 → 模型」"');
  expect(claudeOutHtml).toContain('添加 Claude 订阅');
  const fixLinkTag = claudeOutHtml.match(/<a[^>]*data-testid="queue-blocked-fix"[^>]*>/)?.[0] ?? '';
  expect(fixLinkTag).toContain('data-variant="ghost"');
  expect(fixLinkTag).not.toContain('data-variant="secondary"');
  expect(fixLinkTag).not.toContain('border-border');
  expect(claudeOutEnHtml).toContain('Queued: the team has no usable Claude subscription');
  expect(claudeOutEnHtml).not.toMatch(
    /data-testid="failure-marker-label"[^>]*>[^<]*claude setup-token/,
  );
  expect(claudeOutEnHtml).toContain('data-testid="info-tip"');
  expect(claudeOutEnHtml).toContain(
    'aria-label="Run claude setup-token in a terminal and add the token under Settings → Model"',
  );
});
