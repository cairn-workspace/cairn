import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactBody } from '../src/board/artifact/artifact-panel.js';
import {
  conversationPanelKey,
  resetSidePanelStoreForTest,
  sidePanelStore,
} from '../src/board/side-panel-store.js';
import { I18nProvider } from '../src/i18n/provider.js';
import type { KeyHandler } from '../src/keymap/keymap.js';
import { installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const registered = new Map<string, { handler: KeyHandler; enabled: boolean }>();

vi.mock('../src/keymap/keymap.js', () => ({
  useKeyCommand: (id: string, handler: KeyHandler, enabled = true) => {
    registered.set(id, { handler, enabled });
  },
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: 'team-1' }),
}));

vi.mock('../src/board/artifact/file-artifact.js', () => ({
  FileArtifact: () => h('div', { 'data-testid': 'mock-file-artifact' }),
}));

vi.mock('../src/board/artifact/page-artifact.js', () => ({
  PageArtifact: () => h('div', { 'data-testid': 'mock-page-artifact' }),
}));

let root: Root | null = null;

afterEach(() => {
  if (root !== null) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  registered.clear();
  resetSidePanelStoreForTest();
});

const SAMPLE_TARGET = {
  key: 'file:demo.html',
  path: 'demo.html',
  name: 'demo.html',
  machineId: 'machine-1',
};

describe('ArtifactBody fullscreen Escape and maximized reset (#5583)', () => {
  it('exits maximized mode on first Escape before closing the panel on second Escape', () => {
    const { host } = installDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const closePanel = vi.fn();
    const onExitMaximized = vi.fn();

    root = createRoot(host as never);

    const renderBody = (maximized: boolean) => {
      act(() => {
        root?.render(
          h(
            QueryClientProvider,
            { client: qc },
            h(I18nProvider, {
              initialLocale: 'zh',
              children: h(ArtifactBody, {
                target: SAMPLE_TARGET,
                keptTargets: [SAMPLE_TARGET],
                active: true,
                maximized,
                onExitMaximized,
                closePanel,
              }),
            }),
          ),
        );
      });
    };

    renderBody(true);
    const first = registered.get('artifact.close');
    expect(first?.enabled).toBe(true);
    first?.handler(null);

    expect(onExitMaximized).toHaveBeenCalledTimes(1);
    expect(closePanel).not.toHaveBeenCalled();

    renderBody(false);
    const second = registered.get('artifact.close');
    second?.handler(null);

    expect(onExitMaximized).toHaveBeenCalledTimes(1);
    expect(closePanel).toHaveBeenCalledTimes(1);
  });

  it('clears maximized state when sidePanelStore.collapse() is called', () => {
    const convKey = conversationPanelKey('proj-a');
    sidePanelStore.openFile(convKey, SAMPLE_TARGET);
    sidePanelStore.setMaximized(convKey, true);
    expect(sidePanelStore.stateOf(convKey).maximized).toBe(true);

    sidePanelStore.collapse();

    expect(sidePanelStore.isShown()).toBe(false);
    expect(sidePanelStore.stateOf(convKey).maximized).toBe(false);
  });
});
