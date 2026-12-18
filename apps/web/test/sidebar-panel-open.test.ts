import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationOf,
  leaveProjectTarget,
  sidePanelOpen,
  storedPaneShown,
} from '../src/board/app-sidebar.js';
import {
  conversationPanelKey,
  resetSidePanelStoreForTest,
  sidePanelStore,
} from '../src/board/side-panel-store.js';

function memoryStorage(): Storage {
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

const openHere = (search: string) =>
  sidePanelOpen('/app', search, storedPaneShown(conversationOf(search)));

describe('sidebar side-panel check', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', memoryStorage());
    resetSidePanelStoreForTest();
  });

  it('stays open while a project switch drops the pane param before the store restores it', () => {
    sidePanelStore.openPane(conversationPanelKey('proj-b'), 'tasks');
    expect(openHere('?project=proj-b&chat=1')).toBe(true);
    expect(openHere('?project=proj-b&chat=1&pane=tasks')).toBe(true);
  });

  it('counts neither the launcher nor an artifact as an open pane', () => {
    sidePanelStore.openPane(conversationPanelKey('proj-b'), 'tasks');
    expect(openHere('?project=proj-c&chat=1')).toBe(false);
    sidePanelStore.openFile(conversationPanelKey('proj-d'), { key: 'att-1', name: 'main.py' });
    expect(openHere('?project=proj-d&chat=1')).toBe(false);
  });

  it('is closed once the panel is collapsed', () => {
    sidePanelStore.openPane(conversationPanelKey(null), 'tasks');
    sidePanelStore.collapse();
    expect(openHere('')).toBe(false);
  });
});

describe('leaveProjectTarget', () => {
  it('strips project and conversation params when archiving the open project', () => {
    expect(
      leaveProjectTarget(
        '?project=proj-a&chat=1&task=task-1&pane=tasks&tab=running&thread=th-1&artifact=a-1&memories=1&memoryId=m-1',
        'proj-a',
      ),
    ).toEqual({ pathname: '/app', search: '' });
  });

  it('keeps global fixture params while leaving the archived project', () => {
    expect(
      leaveProjectTarget(
        '?scenario=home-c&sim=1&project=proj-a&chat=1&task=task-1&pane=tasks',
        'proj-a',
      ),
    ).toEqual({ pathname: '/app', search: '?scenario=home-c&sim=1' });
  });

  it('returns null when another project or Coordinator is open', () => {
    expect(leaveProjectTarget('?project=proj-b&chat=1&pane=tasks', 'proj-a')).toBeNull();
    expect(leaveProjectTarget('?pane=tasks', 'proj-a')).toBeNull();
  });
});
