import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationPanelKey,
  resetSidePanelStoreForTest,
  SIDE_PANEL_CONVERSATIONS_KEY,
  sidePanelStore,
} from '../src/board/side-panel-store.js';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('per-conversation side-panel store', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    storage.clear();
    resetSidePanelStoreForTest();
  });

  it('persists open pane tabs and active tab separately per conversation and keeps panel open across switches', () => {
    const coord = conversationPanelKey(null);
    const projA = conversationPanelKey('proj-a');
    const projB = conversationPanelKey('proj-b');

    sidePanelStore.openPane(coord, 'tasks');
    sidePanelStore.openPane(coord, 'browser');
    expect(sidePanelStore.isShown()).toBe(true);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['tasks', 'browser'],
      selected: 'browser',
    });

    sidePanelStore.openPane(projA, 'made');
    expect(sidePanelStore.stateOf(projA)).toMatchObject({
      panes: ['made'],
      selected: 'made',
    });

    const switchToCoord = sidePanelStore.syncForConversation(coord);
    expect(switchToCoord.shown).toBe(true);
    expect(switchToCoord.state.selected).toBe('browser');
    expect(switchToCoord.state.panes).toEqual(['tasks', 'browser']);

    const switchToA = sidePanelStore.syncForConversation(projA);
    expect(switchToA.shown).toBe(true);
    expect(switchToA.state.selected).toBe('made');

    const switchToB = sidePanelStore.syncForConversation(projB);
    expect(switchToB.shown).toBe(true);
    expect(switchToB.state.panes).toEqual([]);
    expect(switchToB.state.selected).toBeNull();
  });

  it('keeps panel collapsed across conversation switches while preserving saved tabs', () => {
    const coord = conversationPanelKey(null);
    const projA = conversationPanelKey('proj-a');

    sidePanelStore.openPane(coord, 'tasks');
    sidePanelStore.openPane(projA, 'machines');
    sidePanelStore.collapse();
    expect(sidePanelStore.isShown()).toBe(false);

    const switched = sidePanelStore.syncForConversation(coord);
    expect(switched.shown).toBe(false);
    expect(switched.state.panes).toEqual(['tasks']);
    expect(switched.state.selected).toBe('tasks');

    sidePanelStore.reopen(coord);
    expect(sidePanelStore.isShown()).toBe(true);
    expect(sidePanelStore.stateOf(coord).selected).toBe('tasks');
  });

  it('closes other files from a file and other panels from a panel, leaving the other group open', () => {
    const coord = conversationPanelKey(null);
    const released: string[] = [];
    const options = {
      onReleasePane: (pane: string) => released.push(`pane:${pane}`),
      onReleaseFile: (key: string) => released.push(`file:${key}`),
    };
    const fileA = { key: 'att-a.md', name: 'spec.md' };
    const fileB = { key: 'att-b.png', name: 'shot.png' };
    const fileC = { key: 'att-c.pdf', name: 'offer.pdf' };

    sidePanelStore.openPane(coord, 'tasks');
    sidePanelStore.openPane(coord, 'machines');
    sidePanelStore.openFile(coord, fileA);
    sidePanelStore.openFile(coord, fileB);
    sidePanelStore.openFile(coord, fileC);

    sidePanelStore.closeOtherTabs(coord, { kind: 'file', key: fileB.key }, options);
    expect(released).toEqual(['file:att-a.md', 'file:att-c.pdf']);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['tasks', 'machines'],
      files: [fileB],
      file: fileB.key,
      selected: 'artifact',
    });

    released.length = 0;
    sidePanelStore.closeOtherTabs(coord, { kind: 'pane', pane: 'machines' }, options);
    expect(released).toEqual(['pane:tasks']);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['machines'],
      files: [fileB],
      file: fileB.key,
      selected: 'machines',
    });
    expect(sidePanelStore.isShown()).toBe(true);
  });

  it('selects next pane -> next file -> collapses cleanly on close and runs release hook synchronously', () => {
    const coord = conversationPanelKey(null);
    const released: string[] = [];
    const fileA = { key: 'att-a.md', name: 'spec.md' };
    const fileB = { key: 'att-b.png', name: 'shot.png' };

    sidePanelStore.openPane(coord, 'tasks');
    sidePanelStore.openPane(coord, 'browser');
    sidePanelStore.openFile(coord, fileA);
    sidePanelStore.openFile(coord, fileB);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['tasks', 'browser'],
      selected: 'artifact',
      files: [fileA, fileB],
      file: fileB.key,
    });

    sidePanelStore.closeFile(coord, fileB.key, { onReleaseFile: (key) => released.push(`file:${key}`) });
    expect(released).toEqual(['file:att-b.png']);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      selected: 'artifact',
      file: fileA.key,
    });

    sidePanelStore.closeFile(coord, fileA.key, { onReleaseFile: (key) => released.push(`file:${key}`) });
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      selected: 'browser',
      files: [],
      file: null,
    });
    expect(sidePanelStore.isShown()).toBe(true);

    sidePanelStore.closePane(coord, 'browser', {
      onReleasePane: (pane) => released.push(`pane:${pane}`),
    });
    expect(released).toContain('pane:browser');
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['tasks'],
      selected: 'tasks',
    });
    expect(sidePanelStore.isShown()).toBe(true);

    sidePanelStore.closePane(coord, 'tasks', {
      onReleasePane: (pane) => released.push(`pane:${pane}`),
    });
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: [],
      selected: null,
    });
    expect(sidePanelStore.isShown()).toBe(false);
  });

  it('persists conversation tabs in sessionStorage across reloads', () => {
    const coord = conversationPanelKey(null);
    const projA = conversationPanelKey('proj-a');
    sidePanelStore.openPane(coord, 'tasks');
    sidePanelStore.openPane(projA, 'machines');
    sidePanelStore.setMaximized(projA, true);

    expect(sessionStorage.getItem(SIDE_PANEL_CONVERSATIONS_KEY)).not.toBeNull();
    resetSidePanelStoreForTest();

    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      panes: ['tasks'],
      selected: 'tasks',
      maximized: false,
    });
    expect(sidePanelStore.stateOf(projA)).toMatchObject({
      panes: ['machines'],
      selected: 'machines',
      maximized: true,
    });
  });

  it('sets maximized when openFile requests it and preserves state otherwise', () => {
    const coord = conversationPanelKey(null);
    sidePanelStore.openFile(coord, { key: 'a.html', name: 'a.html' }, null, { maximize: true });
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      selected: 'artifact',
      file: 'a.html',
      maximized: true,
    });

    sidePanelStore.openFile(coord, { key: 'b.html', name: 'b.html' }, null);
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      file: 'b.html',
      maximized: true,
    });

    sidePanelStore.openFile(coord, { key: 'c.md', name: 'c.md' }, null, { maximize: false });
    expect(sidePanelStore.stateOf(coord)).toMatchObject({
      file: 'c.md',
      maximized: false,
    });
  });

  it('does not leak project files into coordinator via legacy cairn.artifact-tabs after reload (#5619)', () => {
    const coord = conversationPanelKey(null);
    const projA = conversationPanelKey('proj-a');
    const projectFile = { key: 'team-1/demo-notes.md', name: 'demo-web-app-notes.md' };

    sidePanelStore.openFile(projA, projectFile);
    expect(sessionStorage.getItem('cairn.artifact-tabs')).toBeNull();

    resetSidePanelStoreForTest();
    expect(sidePanelStore.stateOf(coord).files).toEqual([]);
    expect(sidePanelStore.stateOf(projA).files).toEqual([projectFile]);
  });

  it('migrates legacy cairn.artifact-tabs only when cairn.side-panel-conversations is absent (#5619)', () => {
    const coord = conversationPanelKey(null);
    const legacyFile = { key: 'team-1/legacy.md', name: 'legacy.md' };
    sessionStorage.setItem('cairn.artifact-tabs', JSON.stringify([legacyFile]));

    expect(sidePanelStore.stateOf(coord).files).toEqual([legacyFile]);

    sidePanelStore.closeFile(coord, legacyFile.key);
    resetSidePanelStoreForTest();
    expect(sidePanelStore.stateOf(coord).files).toEqual([]);
  });
});
