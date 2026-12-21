import { safeSessionStorage } from '../safe-storage.js';
import type { FileTarget } from './file-pane.js';
import {
  isSidePanelPane,
  runSidePanelOpen,
  runSidePanelRelease,
  type SidePanelLifecycleContext,
  type SidePanelPane,
} from './side-panel-panes.js';

export const SIDE_PANEL_CONVERSATIONS_KEY = 'cairn.side-panel-conversations';
const LEGACY_ARTIFACT_TABS_KEY = 'cairn.artifact-tabs';
const MAX_FILES_PER_CONVERSATION = 12;

export interface ConversationSidePanelState {
  panes: readonly SidePanelPane[];
  selected: SidePanelPane | null;
  files: readonly FileTarget[];
  file: string | null;
  maximized: boolean;
  fullscreenOver: FullscreenOver | null;
}

export interface FullscreenOver {
  key: string;
  file: string;
}

interface PersistedStore {
  keepShown: boolean;
  byConversation: Record<string, ConversationSidePanelState>;
}

const EMPTY_CONVERSATION_STATE: ConversationSidePanelState = {
  panes: [],
  selected: null,
  files: [],
  file: null,
  maximized: false,
  fullscreenOver: null,
};

let storeCache: PersistedStore | null = null;
let cachedRaw: string | null = null;
let cachedLegacyTabsRaw: string | null = null;
let memoryOnly = false;
const listeners = new Set<() => void>();

export function conversationPanelKey(projectId: string | null): string {
  return projectId === null ? 'coordinator' : `project:${projectId}`;
}

function sanitizeFiles(value: unknown): FileTarget[] {
  if (!Array.isArray(value)) return [];
  const out: FileTarget[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as FileTarget).key === 'string' &&
      typeof (item as FileTarget).name === 'string' &&
      (item as FileTarget).key !== '' &&
      !seen.has((item as FileTarget).key)
    ) {
      seen.add((item as FileTarget).key);
      out.push({ key: (item as FileTarget).key, name: (item as FileTarget).name });
    }
  }
  return out.slice(-MAX_FILES_PER_CONVERSATION);
}

function sanitizeConversationState(value: unknown): ConversationSidePanelState {
  if (typeof value !== 'object' || value === null) return EMPTY_CONVERSATION_STATE;
  const raw = value as Record<string, unknown>;
  const panes: SidePanelPane[] = [];
  if (Array.isArray(raw.panes)) {
    for (const item of raw.panes) {
      if (
        typeof item === 'string' &&
        isSidePanelPane(item) &&
        item !== 'artifact' &&
        !panes.includes(item)
      ) {
        panes.push(item);
      }
    }
  }
  const files = sanitizeFiles(raw.files);
  const rawFile = typeof raw.file === 'string' ? raw.file : null;
  const file =
    rawFile !== null && files.some((item) => item.key === rawFile)
      ? rawFile
      : (files.at(-1)?.key ?? null);
  const rawSelected =
    typeof raw.selected === 'string' && isSidePanelPane(raw.selected) ? raw.selected : null;
  const selected =
    rawSelected === 'artifact'
      ? files.length > 0
        ? 'artifact'
        : (panes.at(-1) ?? null)
      : rawSelected !== null && panes.includes(rawSelected)
        ? rawSelected
        : (panes.at(-1) ?? (files.length > 0 ? 'artifact' : null));
  return {
    panes,
    selected,
    files,
    file,
    maximized: raw.maximized === true && (panes.length > 0 || files.length > 0),
    fullscreenOver: null,
  };
}

function resolveSessionStorage(): Storage | null {
  const fromWindow = safeSessionStorage();
  if (fromWindow !== null) return fromWindow;
  try {
    return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

function readLegacyArtifactTabs(): FileTarget[] {
  const storage = resolveSessionStorage();
  if (storage === null) return [];
  const raw = storage.getItem(LEGACY_ARTIFACT_TABS_KEY);
  if (raw === null) return [];
  try {
    return sanitizeFiles(JSON.parse(raw));
  } catch {
    return [];
  }
}

function readStore(): PersistedStore {
  const storage = resolveSessionStorage();
  if (storage === null || memoryOnly) {
    storeCache ??= { keepShown: false, byConversation: {} };
    return storeCache;
  }
  const raw = storage.getItem(SIDE_PANEL_CONVERSATIONS_KEY);
  const legacyRaw = storage.getItem(LEGACY_ARTIFACT_TABS_KEY);
  if (storeCache !== null && raw === cachedRaw && legacyRaw === cachedLegacyTabsRaw) {
    return storeCache;
  }
  cachedRaw = raw;
  cachedLegacyTabsRaw = legacyRaw;
  let parsed: PersistedStore = { keepShown: false, byConversation: {} };
  if (raw !== null) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const byConversation: Record<string, ConversationSidePanelState> = {};
      if (typeof obj.byConversation === 'object' && obj.byConversation !== null) {
        for (const [key, entry] of Object.entries(obj.byConversation as Record<string, unknown>)) {
          byConversation[key] = sanitizeConversationState(entry);
        }
      }
      parsed = { keepShown: obj.keepShown === true, byConversation };
    } catch {
      parsed = { keepShown: false, byConversation: {} };
    }
  }
  if (raw === null && legacyRaw !== null) {
    const legacyFiles = readLegacyArtifactTabs();
    if (legacyFiles.length > 0) {
      const currentCoord = parsed.byConversation.coordinator ?? EMPTY_CONVERSATION_STATE;
      if (currentCoord.files.length === 0) {
        parsed = {
          ...parsed,
          byConversation: {
            ...parsed.byConversation,
            coordinator: {
              ...currentCoord,
              files: legacyFiles,
              file: legacyFiles.at(-1)?.key ?? null,
            },
          },
        };
      }
    }
  }
  storeCache = parsed;
  return storeCache;
}

function writeStore(next: PersistedStore): void {
  storeCache = next;
  const serialized = JSON.stringify(next);
  cachedRaw = serialized;
  try {
    const storage = resolveSessionStorage();
    storage?.setItem(SIDE_PANEL_CONVERSATIONS_KEY, serialized);
  } catch {
    memoryOnly = true;
  }
  for (const listener of listeners) listener();
}

function updateConversation(
  conversationKey: string,
  updater: (
    current: ConversationSidePanelState,
    store: PersistedStore,
  ) => {
    state: ConversationSidePanelState;
    keepShown?: boolean;
  },
): ConversationSidePanelState {
  const store = readStore();
  const current = store.byConversation[conversationKey] ?? EMPTY_CONVERSATION_STATE;
  const updated = updater(current, store);
  const nextStore: PersistedStore = {
    keepShown: updated.keepShown ?? store.keepShown,
    byConversation: {
      ...store.byConversation,
      [conversationKey]: updated.state,
    },
  };
  writeStore(nextStore);
  return updated.state;
}

export function tabsWithFile(
  tabs: readonly FileTarget[],
  target: FileTarget,
  replaces: string | null,
): FileTarget[] {
  if (tabs.some((tab) => tab.key === target.key))
    return tabs.map((tab) => (tab.key === target.key ? target : tab));
  if (replaces !== null && tabs.some((tab) => tab.key === replaces))
    return tabs.map((tab) => (tab.key === replaces ? target : tab));
  return [...tabs, target].slice(-MAX_FILES_PER_CONVERSATION);
}

export function resetSidePanelStoreForTest(): void {
  storeCache = null;
  cachedRaw = null;
  cachedLegacyTabsRaw = null;
  memoryOnly = false;
  listeners.clear();
}

export interface SidePanelCloseOptions {
  lifecycle?: SidePanelLifecycleContext;
  onReleasePane?: (pane: SidePanelPane) => void;
  onReleaseFile?: (key: string) => void;
}

export const sidePanelStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  isShown(): boolean {
    return readStore().keepShown;
  },

  stateOf(conversationKey: string): ConversationSidePanelState {
    return readStore().byConversation[conversationKey] ?? EMPTY_CONVERSATION_STATE;
  },

  syncForConversation(conversationKey: string): {
    shown: boolean;
    state: ConversationSidePanelState;
  } {
    const store = readStore();
    return {
      shown: store.keepShown,
      state: store.byConversation[conversationKey] ?? EMPTY_CONVERSATION_STATE,
    };
  },

  openPane(
    conversationKey: string,
    pane: SidePanelPane,
    lifecycle?: SidePanelLifecycleContext,
  ): ConversationSidePanelState {
    runSidePanelOpen(pane, lifecycle);
    return updateConversation(conversationKey, (current) => {
      if (pane === 'artifact') {
        const nextFile = current.file ?? current.files.at(-1)?.key ?? null;
        return {
          keepShown: true,
          state: {
            ...current,
            selected: nextFile !== null ? 'artifact' : current.selected,
            file: nextFile,
          },
        };
      }
      const panes = current.panes.includes(pane) ? current.panes : [...current.panes, pane];
      return {
        keepShown: true,
        state: {
          ...current,
          panes,
          selected: pane,
        },
      };
    });
  },

  selectPane(conversationKey: string, pane: SidePanelPane): ConversationSidePanelState {
    return updateConversation(conversationKey, (current) => {
      if (pane === 'artifact') {
        if (current.files.length === 0) return { keepShown: true, state: current };
        return {
          keepShown: true,
          state: {
            ...current,
            selected: 'artifact',
            file: current.file ?? current.files.at(-1)?.key ?? null,
          },
        };
      }
      const panes = current.panes.includes(pane) ? current.panes : [...current.panes, pane];
      return {
        keepShown: true,
        state: {
          ...current,
          panes,
          selected: pane,
        },
      };
    });
  },

  openFile(
    conversationKey: string,
    target: FileTarget,
    replaces: string | null = null,
    options?: { maximize?: boolean },
  ): ConversationSidePanelState {
    return updateConversation(conversationKey, (current, store) => {
      const files = tabsWithFile(current.files, target, replaces);
      const docked =
        store.keepShown && !current.maximized && current.selected === 'artifact'
          ? current.file
          : null;
      return {
        keepShown: true,
        state: {
          ...current,
          files,
          file: target.key,
          selected: 'artifact',
          ...(options?.maximize !== undefined ? { maximized: options.maximize } : {}),
          fullscreenOver:
            options?.maximize === true && docked !== null && docked !== target.key
              ? { key: target.key, file: docked }
              : null,
        },
      };
    });
  },

  selectFile(conversationKey: string, target: FileTarget): ConversationSidePanelState {
    return updateConversation(conversationKey, (current) => {
      const files = tabsWithFile(current.files, target, null);
      return {
        keepShown: true,
        state: {
          ...current,
          files,
          file: target.key,
          selected: 'artifact',
          fullscreenOver:
            current.fullscreenOver?.key === target.key ? current.fullscreenOver : null,
        },
      };
    });
  },

  closePane(
    conversationKey: string,
    pane: SidePanelPane,
    options?: SidePanelCloseOptions,
  ): ConversationSidePanelState {
    const current = sidePanelStore.stateOf(conversationKey);
    if (pane === 'artifact') {
      const keys = current.files.map((item) => item.key);
      runSidePanelRelease('artifact', { ...options?.lifecycle, fileKeys: keys });
      for (const key of keys) options?.onReleaseFile?.(key);
    } else {
      runSidePanelRelease(pane, options?.lifecycle);
    }
    options?.onReleasePane?.(pane);

    return updateConversation(conversationKey, (state, store) => {
      if (pane === 'artifact') {
        const nextPane = state.panes.at(-1) ?? null;
        return {
          keepShown: nextPane !== null ? store.keepShown : false,
          state: {
            ...state,
            files: [],
            file: null,
            selected: nextPane,
            maximized: nextPane !== null ? state.maximized : false,
            fullscreenOver: null,
          },
        };
      }
      const index = state.panes.indexOf(pane);
      const panes = state.panes.filter((item) => item !== pane);
      const wasActive = state.selected === pane;
      let selected = state.selected;
      let file = state.file;
      if (wasActive) {
        if (panes.length > 0) {
          selected = panes[Math.min(Math.max(index, 0), panes.length - 1)] ?? null;
        } else if (state.files.length > 0) {
          selected = 'artifact';
          file = state.file ?? state.files.at(-1)?.key ?? null;
        } else {
          selected = null;
        }
      }
      const hasAny = panes.length > 0 || state.files.length > 0;
      return {
        keepShown: hasAny ? store.keepShown : false,
        state: {
          ...state,
          panes,
          selected,
          file,
          maximized: hasAny ? state.maximized : false,
        },
      };
    });
  },

  closeFile(
    conversationKey: string,
    key: string,
    options?: SidePanelCloseOptions,
  ): ConversationSidePanelState {
    runSidePanelRelease('artifact', {
      ...options?.lifecycle,
      fileKeys: [key],
    });
    options?.onReleaseFile?.(key);

    return updateConversation(conversationKey, (state, store) => {
      const index = state.files.findIndex((item) => item.key === key);
      const files = state.files.filter((item) => item.key !== key);
      const over = state.fullscreenOver;
      if (over?.key === key && state.file === key && files.some((item) => item.key === over.file)) {
        return {
          state: {
            ...state,
            files,
            file: over.file,
            selected: 'artifact',
            maximized: false,
            fullscreenOver: null,
          },
        };
      }
      const wasActiveFile = state.file === key;
      const wasArtifactActive = state.selected === 'artifact';
      let file = state.file;
      let selected = state.selected;
      if (wasActiveFile || (wasArtifactActive && files.length === 0)) {
        if (files.length > 0) {
          const next = files[Math.min(Math.max(index, 0), files.length - 1)];
          file = next?.key ?? null;
        } else {
          file = null;
          if (wasArtifactActive) {
            selected = state.panes.at(-1) ?? null;
          }
        }
      }
      const hasAny = state.panes.length > 0 || files.length > 0;
      return {
        keepShown: hasAny ? store.keepShown : false,
        state: {
          ...state,
          files,
          file,
          selected,
          maximized: hasAny ? state.maximized : false,
          fullscreenOver: over?.key === key ? null : over,
        },
      };
    });
  },

  closeOtherTabs(
    conversationKey: string,
    keep: { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string },
    options?: SidePanelCloseOptions,
  ): ConversationSidePanelState {
    const current = sidePanelStore.stateOf(conversationKey);
    if (keep.kind === 'pane') {
      if (!current.panes.includes(keep.pane)) return current;
      for (const p of current.panes) {
        if (p === keep.pane) continue;
        runSidePanelRelease(p, options?.lifecycle);
        options?.onReleasePane?.(p);
      }
      return updateConversation(conversationKey, (state) => ({
        state: { ...state, panes: [keep.pane], selected: keep.pane },
      }));
    }
    const kept = current.files.find((f) => f.key === keep.key);
    if (kept === undefined) return current;
    const dropKeys = current.files.filter((f) => f.key !== keep.key).map((f) => f.key);
    if (dropKeys.length > 0) {
      runSidePanelRelease('artifact', { ...options?.lifecycle, fileKeys: dropKeys });
      for (const k of dropKeys) options?.onReleaseFile?.(k);
    }
    return updateConversation(conversationKey, (state) => ({
      state: { ...state, files: [kept], file: kept.key, selected: 'artifact' },
    }));
  },

  collapse(): void {
    const store = readStore();
    const hasMaximized = Object.values(store.byConversation).some((state) => state.maximized);
    if (!store.keepShown && !hasMaximized) return;
    const byConversation = hasMaximized
      ? Object.fromEntries(
          Object.entries(store.byConversation).map(([key, state]) => [
            key,
            state.maximized ? { ...state, maximized: false } : state,
          ]),
        )
      : store.byConversation;
    writeStore({ ...store, keepShown: false, byConversation });
  },

  reopen(conversationKey: string): ConversationSidePanelState {
    const store = readStore();
    writeStore({ ...store, keepShown: true });
    return sidePanelStore.stateOf(conversationKey);
  },

  setMaximized(conversationKey: string, maximized: boolean): ConversationSidePanelState {
    return updateConversation(conversationKey, (current) => ({
      state: {
        ...current,
        maximized,
        fullscreenOver: null,
      },
    }));
  },
};

export function resolveSidePanelVisibility(input: {
  paneShown: boolean;
  urlArtifact: FileTarget | null;
  urlPane: SidePanelPane | null;
  panelShown: boolean;
  convPanel: ConversationSidePanelState;
}): {
  activePane: SidePanelPane | null;
  sidePanelVisible: boolean;
  pane: SidePanelPane | null;
} {
  const storedArtifactAvailable =
    input.convPanel.selected === 'artifact' &&
    (input.convPanel.files.some((item) => item.key === input.convPanel.file) ||
      input.convPanel.files.length > 0);
  const storedPane: SidePanelPane | null = !input.panelShown
    ? null
    : input.convPanel.selected === 'artifact'
      ? storedArtifactAvailable
        ? 'artifact'
        : 'tasks'
      : (input.convPanel.selected ?? 'tasks');
  const activePane: SidePanelPane | null =
    input.urlArtifact !== null ? 'artifact' : input.urlPane !== null ? input.urlPane : storedPane;
  const sidePanelVisible = input.paneShown && activePane !== null;
  return {
    activePane,
    sidePanelVisible,
    pane: sidePanelVisible ? activePane : null,
  };
}
