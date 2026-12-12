import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { OarInspectorShellPanel } from '../src/oar/inspector-shell-panel.js';

describe('machine-scoped manual terminal surface', () => {
  test('the shell panel keeps one runner per machine and translated chrome', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'machine-42', label: 'Mac mini' }],
          state: 'closed',
          defaultOpen: true,
          labels: {
            title: '手动终端',
            runnerLabel: '执行机',
            terminalTitle: '手动终端',
            emptyRunners: '暂无可用的终端',
            connecting: '正在连接',
            connected: '已连接',
            closed: '已关闭',
            error: '无法连接手动终端',
          },
        }),
      }),
    );
    expect(html).toContain('data-runner-id="machine-42"');
    expect(html.match(/data-runner-id=/g)).toHaveLength(1);
    expect(html).toContain('手动终端');
    expect(html).toContain('data-testid="oar-shell-terminal-host"');
  });

  test('the 电脑 tab wires the screen frame, the browser and the xterm adapter without the duplicate AGY card', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/board/machines-panel.tsx'),
      'utf8',
    );
    for (const needle of [
      "t('手动终端')",
      '<OarInspectorShellPanel',
      'createMachineShellAdapter(',
      '<ScreenFrame',
    ]) {
      expect(source).toContain(needle);
    }
    // The browser pane takes its state from the tab (so its controls can sit on the runner's name row).
    expect(source).toMatch(/<BrowserPane\s+pane=\{browserPane\}[^>]*\/>/);
    expect(source).toContain('useBrowserPane()');
    expect(source).not.toContain('useAgyRuntimeInventory');
    expect(source).not.toContain('summarizeAgyRuntime');
    expect(source).not.toContain('useComputerSteps');
  });
});
