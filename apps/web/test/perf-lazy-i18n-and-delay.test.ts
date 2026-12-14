import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scheduleDelayedFlag, SKELETON_DELAY_MS } from '../src/hooks/use-delayed-loading.js';
import { currentEnDict, loadEnDict } from '../src/i18n/dict.js';

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Slice 5.3 web performance optimizations', () => {
  test('never imports the English dictionary statically outside the lazy loader', async () => {
    const srcRoot = resolve(import.meta.dirname, '../src');
    const staticEnImporters = collectSourceFiles(srcRoot).filter((file) => {
      if (file.endsWith('/i18n/en.ts') || file.endsWith('/i18n/dict.ts')) return false;
      const content = readFileSync(file, 'utf8');
      return /import\s+\{[^}]*\bEN\b[^}]*\}\s+from\s+['"][^'"]*i18n\/en\.js['"]/.test(content);
    });
    expect(staticEnImporters).toEqual([]);

    const dict = await loadEnDict();
    expect(dict['设置']).toBe('Settings');
    expect(currentEnDict()['设置']).toBe('Settings');
  });

  test('code-splits every settings section page with retryableLazy', () => {
    const settingsSrc = readFileSync(
      resolve(import.meta.dirname, '../src/settings/settings-page.tsx'),
      'utf8',
    );
    for (const pageImport of [
      'account-page',
      'model-routing-page',
      'machines-page',
      'mcp-servers-page',
      'secrets-page',
      'skills-page',
      'im-page',
      'remote-access-page',
    ]) {
      expect(settingsSrc).not.toMatch(new RegExp(`^import\\s+.*${pageImport}`, 'm'));
      expect(settingsSrc).toContain(pageImport);
    }
    expect(settingsSrc).toContain('retryableLazy');
    expect(settingsSrc).toContain('<Suspense');
  });

  test('delays loading skeletons by 200ms and cancels cleanly when loading finishes early', () => {
    expect(SKELETON_DELAY_MS).toBe(200);
    vi.useFakeTimers();

    const changes: boolean[] = [];
    const stopEarly = scheduleDelayedFlag(true, SKELETON_DELAY_MS, (next) => changes.push(next));
    expect(changes).toEqual([false]);
    vi.advanceTimersByTime(199);
    expect(changes).toEqual([false]);
    stopEarly();
    vi.advanceTimersByTime(50);
    expect(changes).toEqual([false]);

    const readyChanges: boolean[] = [];
    const stopReady = scheduleDelayedFlag(true, SKELETON_DELAY_MS, (next) =>
      readyChanges.push(next),
    );
    expect(readyChanges).toEqual([false]);
    vi.advanceTimersByTime(200);
    expect(readyChanges).toEqual([false, true]);
    stopReady();

    const querySrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/query-state.tsx'),
      'utf8',
    );
    expect(querySrc).toContain('useDelayedLoading');

    const convoSkeletonSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/conversation-skeleton.tsx'),
      'utf8',
    );
    expect(convoSkeletonSrc).toContain('useDelayedLoading');
  });

  test('keeps main.tsx boot graph lazy for Gate 7 warm TTI and buffers boot search shortcut', () => {
    const srcRoot = resolve(import.meta.dirname, '../src');
    const mainSrc = readFileSync(join(srcRoot, 'main.tsx'), 'utf8');
    expect(mainSrc).not.toMatch(/^import\s+.*\bflushSync\b/m);
    expect(mainSrc).not.toMatch(/^import\s+.*\.\/App\.js/m);
    expect(mainSrc).not.toMatch(/^import\s+.*from\s+'react(?:-dom\/client)?'/m);
    expect(mainSrc).not.toMatch(/^import\s+.*\.\/desktop-shell\.js/m);
    expect(mainSrc).not.toMatch(/^import\s+.*\.\/stale-build-reload\.js/m);
    expect(mainSrc).not.toMatch(/^import\s+.*\.\/keymap\/keymap\.js/m);
    expect(mainSrc).toContain("import('./App.js')");
    expect(mainSrc).toContain('armBootSearchShortcut');

    const spSrc = readFileSync(join(srcRoot, 'overlay/search-panel.tsx'), 'utf8');
    expect(spSrc).toContain('consumeBootSearchShortcut');
  });
});
