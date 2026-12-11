import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { OarInspectorShellPanel } from '../src/oar/inspector-shell-panel.js';

describe('Area 5 (Web): §11 GUI ⇄ TUI Handoff UI Surface', () => {
  test('OarInspectorShellPanel renders Switch to Terminal / Back to Chat toggle and banner', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'r1', label: 'MacBook' }],
          handoffState: 'OAR_ACTIVE',
          onSwitchToTui: vi.fn(),
          onReturnToGui: vi.fn(),
        }),
      }),
    );
    expect(activeHtml).toContain('data-testid="oar-handoff-toggle"');
    expect(activeHtml).toContain('Switch to Terminal');
    expect(activeHtml).not.toContain('data-testid="oar-handoff-banner"');

    const tuiHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'r1', label: 'MacBook' }],
          handoffState: 'TUI_ACTIVE',
          onSwitchToTui: vi.fn(),
          onReturnToGui: vi.fn(),
        }),
      }),
    );
    expect(tuiHtml).toContain('Back to Chat');
    expect(tuiHtml).toContain('data-testid="oar-handoff-banner"');
    expect(tuiHtml).toContain('This conversation is currently open in Terminal');
  });
});
