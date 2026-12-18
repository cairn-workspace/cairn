import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inlineArtifactKey,
  registerInlineArtifact,
  releaseInlineArtifact,
} from '../src/board/artifact/inline-artifact.js';
import { registerBrowserStream, releaseBrowserStream } from '../src/board/browser-live-view.js';
import {
  getHeldLease,
  registerBrowserLease,
  releaseBrowserPaneResources,
} from '../src/board/browser-pane.js';
import {
  availableSidePanelPanes,
  isSidePanelPane,
  runSidePanelOpen,
  runSidePanelRelease,
  SIDE_PANEL_PANES,
} from '../src/board/side-panel-panes.js';

describe('SIDE_PANEL_PANES registry and lifecycle hooks', () => {
  afterEach(() => {
    releaseBrowserStream('comp-1');
    releaseBrowserPaneResources('team-1', 'comp-1');
    releaseInlineArtifact(inlineArtifactKey('rep-1'));
  });

  it('registers all right-side panes with typed metadata and guards unknown ids', () => {
    const ids = Object.keys(SIDE_PANEL_PANES);
    expect(ids).toEqual(['tasks', 'made', 'browser', 'machines', 'memory', 'artifact']);
    for (const id of ids) {
      expect(isSidePanelPane(id)).toBe(true);
      const entry = SIDE_PANEL_PANES[id as keyof typeof SIDE_PANEL_PANES];
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.icon).toBeDefined();
      expect(typeof entry.available).toBe('function');
      expect(typeof entry.open).toBe('function');
      expect(typeof entry.release).toBe('function');
    }
    expect(isSidePanelPane('unknown-pane')).toBe(false);
    expect(isSidePanelPane('')).toBe(false);
  });

  it('filters launchable panes by availability in registry order', () => {
    const withoutBrowser = availableSidePanelPanes({
      hasBrowser: false,
      hasFiles: false,
    });
    expect(withoutBrowser).toEqual(['tasks', 'made', 'machines', 'memory']);

    const withBrowser = availableSidePanelPanes({
      hasBrowser: true,
      hasFiles: true,
    });
    expect(withBrowser).toEqual(['tasks', 'made', 'browser', 'machines', 'memory']);
  });

  it('runs browser release synchronously, closing active WS stream and revoking control lease', () => {
    const close = vi.fn();
    const revokeLease = vi.fn();
    registerBrowserStream('comp-1', { close, readyState: 1 } as unknown as WebSocket);
    registerBrowserLease('comp-1', { leaseId: 'lease-1', expiresAt: Date.now() + 60_000 });
    expect(getHeldLease('comp-1')).toBe('lease-1');

    runSidePanelOpen('browser', { teamId: 'team-1', browserId: 'comp-1' });
    runSidePanelRelease('browser', {
      teamId: 'team-1',
      browserId: 'comp-1',
      onReleaseBrowserLease: revokeLease,
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(getHeldLease('comp-1')).toBeNull();
    expect(revokeLease).toHaveBeenCalledWith('team-1', 'comp-1', 'lease-1');
  });

  it('runs artifact release synchronously, clearing inline preview artifacts', () => {
    const key = inlineArtifactKey('rep-1');
    registerInlineArtifact(key, {
      title: 'Weekly report',
      markdown: '# Report',
    });
    const onReleaseFile = vi.fn();
    runSidePanelRelease('artifact', {
      fileKeys: [key],
      onReleaseFile,
    });
    expect(onReleaseFile).toHaveBeenCalledWith(key);
  });
});
