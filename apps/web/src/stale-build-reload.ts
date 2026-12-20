const RELOADED_AT_KEY = 'cairn.staleBuildReloadAt';
const RELOAD_GUARD_MS = 30_000;

const deployListeners = new Set<() => void>();
let availableDeployEntry: string | null = null;
let refreshDeployAction: (() => void) | null = null;

function notifyDeployListeners(): void {
  for (const listener of deployListeners) listener();
}

export const newDeployPrompt = {
  mark(entry: string, actions: { prepareReload?: () => void; refresh: () => void }): void {
    refreshDeployAction = () => {
      actions.prepareReload?.();
      actions.refresh();
    };
    if (availableDeployEntry === entry) return;
    availableDeployEntry = entry;
    notifyDeployListeners();
  },
  refresh(): void {
    refreshDeployAction?.();
  },
  availableEntry(): string | null {
    return availableDeployEntry;
  },
  subscribe(listener: () => void): () => void {
    deployListeners.add(listener);
    return () => {
      deployListeners.delete(listener);
    };
  },
};

export function resetNewDeployPromptForTest(): void {
  availableDeployEntry = null;
  refreshDeployAction = null;
  reloadHolds.clear();
  notifyDeployListeners();
}

function guardedReload(
  storage: Storage | null,
  reload: () => void,
  now: () => number,
  prepareReload?: () => void,
): boolean {
  if (storage === null) return false;
  const last = Number(storage.getItem(RELOADED_AT_KEY) ?? 0);
  if (now() - last < RELOAD_GUARD_MS) return false;
  storage.setItem(RELOADED_AT_KEY, String(now()));
  prepareReload?.();
  reload();
  return true;
}

export function reloadOnStaleBuild({
  target,
  storage,
  reload,
  prepareReload,
  isServerReachable,
  now,
}: {
  target: EventTarget;
  storage: Storage | null;
  reload: () => void;
  prepareReload?: () => void;
  isServerReachable?: () => Promise<boolean>;
  now: () => number;
}): void {
  let probing = false;
  target.addEventListener('vite:preloadError', (event) => {
    if (isServerReachable === undefined) {
      if (guardedReload(storage, reload, now, prepareReload)) event.preventDefault();
      return;
    }
    if (storage === null) return;
    const last = Number(storage.getItem(RELOADED_AT_KEY) ?? 0);
    if (now() - last < RELOAD_GUARD_MS || probing) return;
    probing = true;
    void isServerReachable()
      .then(
        (reachable) => {
          if (reachable) guardedReload(storage, reload, now, prepareReload);
        },
        () => {},
      )
      .finally(() => {
        probing = false;
      });
  });
}

const MODULE_SCRIPT_TAG = /<script\b[^>]*>/gi;

export function entryScriptOf(html: string): string | null {
  for (const [tag] of html.matchAll(MODULE_SCRIPT_TAG)) {
    if (!/\btype="module"/i.test(tag)) continue;
    const src = /\bsrc="(\/assets\/[^"]+\.js)"/i.exec(tag)?.[1];
    if (src !== undefined) return src;
  }
  return null;
}

export { OPEN_LAYER_SEL } from './components/ui/layer-selectors.js';

export const NEW_DEPLOY_QUIET_MS = 180_000;
export const RELOAD_SAFE_SEL = '[data-reload-safe]';
const NEW_DEPLOY_RELOADED_KEY = 'cairn.newDeployReloadedEntries';
const RELOADED_ENTRIES_KEPT = 20;
const VISIBILITY_FOCUS_GRACE_MS = 5_000;
export const RELOAD_USER_ACTIVITY_EVENT = 'cairn:user-activity';
const DRAG_OVER_FRESH_MS = 1_000;
const INPUT_EVENTS = [
  'keydown',
  'pointerdown',
  'wheel',
  'touchstart',
  'input',
  'compositionstart',
] as const;
const TEXT_INPUT_TYPES = new Set(['text', 'email', 'url', 'tel', 'number', 'password']);

type TimerHandle = ReturnType<typeof setTimeout>;

const reloadHolds = new Set<symbol>();

export function holdReload(): () => void {
  const hold = Symbol('reload-hold');
  reloadHolds.add(hold);
  return () => {
    reloadHolds.delete(hold);
  };
}

export function holdReloadWhileMutating(client: {
  isMutating(): number;
  getMutationCache(): { subscribe(listener: () => void): () => void };
}): () => void {
  let release: (() => void) | null = null;
  const sync = () => {
    const mutating = client.isMutating() > 0;
    if (mutating && release === null) release = holdReload();
    if (!mutating && release !== null) {
      release();
      release = null;
    }
  };
  const unsubscribe = client.getMutationCache().subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    release?.();
    release = null;
  };
}

interface FieldLike {
  tagName?: string;
  type?: string;
  value?: string;
  textContent?: string | null;
  isContentEditable?: boolean;
  isConnected?: boolean;
  closest?: (selector: string) => unknown;
}

function textFieldOf(target: EventTarget | null): FieldLike | null {
  if (target === null || typeof target !== 'object') return null;
  const field = target as FieldLike;
  if (field.isContentEditable === true || field.tagName === 'TEXTAREA') return field;
  if (field.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((field.type ?? 'text').toLowerCase())) {
    return field;
  }
  return null;
}

function typedTextOf(field: FieldLike): string {
  return (field.isContentEditable === true ? field.textContent : field.value) ?? '';
}

function isFileInput(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const field = target as FieldLike;
  return field.tagName === 'INPUT' && field.type === 'file';
}

function reloadedEntries(storage: Storage): string[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(NEW_DEPLOY_RELOADED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

function recordReloadedEntry(storage: Storage, entry: string): boolean {
  const entries = [...reloadedEntries(storage), entry].slice(-RELOADED_ENTRIES_KEPT);
  try {
    storage.setItem(NEW_DEPLOY_RELOADED_KEY, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

function isReloadSafe(field: FieldLike): boolean {
  return typeof field.closest === 'function' && field.closest(RELOAD_SAFE_SEL) != null;
}

export function reloadOnNewDeploy({
  target,
  windowTarget,
  currentEntry,
  latestEntry,
  visible,
  focused,
  focusInFrame,
  openLayer,
  storage,
  now,
  reload,
  prepareReload,
  onNewBuild,
  every,
  quietMs = NEW_DEPLOY_QUIET_MS,
  setTimer = (run, ms) => globalThis.setTimeout(run, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
}: {
  target: EventTarget;
  windowTarget: EventTarget;
  currentEntry: string;
  latestEntry: () => Promise<string | null>;
  visible: () => boolean;
  focused: () => boolean;
  focusInFrame: () => boolean;
  openLayer: () => boolean;
  storage: Storage | null;
  now: () => number;
  reload: () => void;
  prepareReload?: () => void;
  onNewBuild?: (entry: string) => void;
  every: (run: () => void) => (() => void) | undefined;
  quietMs?: number;
  setTimer?: (run: () => void, ms: number) => TimerHandle;
  clearTimer?: (id: TimerHandle) => void;
}): () => void {
  let disposed = false;
  let checking = false;
  let pendingEntry: string | null = null;
  let timer: TimerHandle | null = null;
  let lastInputAt = now();
  let wasVisible = visible();
  let lastVisibleAt = Number.NEGATIVE_INFINITY;
  let lastDragOverAt = Number.NEGATIVE_INFINITY;
  let draggingFromPage = false;
  let pickingFile = false;
  const typedFields = new Set<FieldLike>();

  const hasUnsavedText = () => {
    for (const field of typedFields) {
      if (field.isConnected === true && typedTextOf(field).trim() !== '') return true;
      typedFields.delete(field);
    }
    return false;
  };

  const inUseRegardlessOfFocus = () =>
    reloadHolds.size > 0 ||
    pickingFile ||
    draggingFromPage ||
    now() - lastDragOverAt < DRAG_OVER_FRESH_MS ||
    openLayer() ||
    hasUnsavedText();

  const clearPendingTimer = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  const schedule = (ms: number) => {
    clearPendingTimer();
    timer = setTimer(() => {
      timer = null;
      consider();
    }, ms);
  };

  const consider = () => {
    clearPendingTimer();
    if (disposed || pendingEntry === null || storage === null) return;
    if (reloadedEntries(storage).includes(pendingEntry)) return;
    if (inUseRegardlessOfFocus()) return;
    if (visible() && (focused() || now() - lastVisibleAt < VISIBILITY_FOCUS_GRACE_MS)) {
      const quietFor = focusInFrame() ? 0 : now() - lastInputAt;
      if (quietFor < quietMs) {
        schedule(quietMs - quietFor);
        return;
      }
    }
    if (!recordReloadedEntry(storage, pendingEntry)) return;
    newDeployPrompt.refresh();
  };

  const check = async () => {
    if (disposed || checking) return;
    checking = true;
    try {
      const latest = await latestEntry().catch(() => null);
      if (disposed || latest === null || latest === currentEntry) return;
      newDeployPrompt.mark(latest, { prepareReload, refresh: reload });
      pendingEntry = latest;
      onNewBuild?.(latest);
    } finally {
      checking = false;
    }
    consider();
  };

  const onInput = (event: Event) => {
    lastInputAt = now();
    if (event.type === 'pointerdown' || event.type === 'keydown') pickingFile = false;
    if (event.type !== 'input') return;
    const field = textFieldOf(event.target);
    if (field !== null && !isReloadSafe(field)) typedFields.add(field);
  };
  const onDragOver = () => {
    lastInputAt = now();
    lastDragOverAt = now();
  };
  const onDragStart = () => {
    lastInputAt = now();
    draggingFromPage = true;
  };
  const onDragDone = () => {
    lastInputAt = now();
    draggingFromPage = false;
    lastDragOverAt = Number.NEGATIVE_INFINITY;
  };
  const onClick = (event: Event) => {
    if (isFileInput(event.target)) pickingFile = true;
  };
  const onPickerDone = (event: Event) => {
    if (isFileInput(event.target)) pickingFile = false;
  };
  const onWindowFocus = (event: Event) => {
    if (event.target !== windowTarget) return;
    lastInputAt = now();
    pickingFile = false;
  };
  const onWindowBlur = (event: Event) => {
    if (event.target === windowTarget && pendingEntry !== null) schedule(0);
  };
  const onUserActivity = () => {
    lastInputAt = now();
  };
  const onVisibilityChange = () => {
    const nextVisible = visible();
    if (nextVisible) {
      if (!wasVisible) {
        lastInputAt = now();
        lastVisibleAt = now();
      }
      wasVisible = true;
      void check();
      return;
    }
    wasVisible = false;
    consider();
  };

  const captured: [string, (event: Event) => void][] = [
    ...INPUT_EVENTS.map((type): [string, (event: Event) => void] => [type, onInput]),
    ['dragenter', onDragOver],
    ['dragover', onDragOver],
    ['dragstart', onDragStart],
    ['dragend', onDragDone],
    ['drop', onDragDone],
    ['click', onClick],
    ['change', onPickerDone],
    ['cancel', onPickerDone],
  ];
  for (const [type, listener] of captured) {
    windowTarget.addEventListener(type, listener, { capture: true, passive: true });
  }
  windowTarget.addEventListener('focus', onWindowFocus);
  windowTarget.addEventListener('blur', onWindowBlur);
  windowTarget.addEventListener(RELOAD_USER_ACTIVITY_EVENT, onUserActivity);
  target.addEventListener('visibilitychange', onVisibilityChange);
  const stopEvery = every(() => {
    if (!disposed) void check();
  });

  return () => {
    disposed = true;
    clearPendingTimer();
    for (const [type, listener] of captured) {
      windowTarget.removeEventListener(type, listener, { capture: true });
    }
    windowTarget.removeEventListener('focus', onWindowFocus);
    windowTarget.removeEventListener('blur', onWindowBlur);
    windowTarget.removeEventListener(RELOAD_USER_ACTIVITY_EVENT, onUserActivity);
    target.removeEventListener('visibilitychange', onVisibilityChange);
    if (typeof stopEvery === 'function') stopEvery();
  };
}
