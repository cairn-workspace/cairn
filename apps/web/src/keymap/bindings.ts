/**
 * Every key Cairn binds, in one table. A component supplies a command's handler with `useKeyCommand`
 * (`keymap.ts`); the key, the context it fires in and its label live here only, so the key a control shows and the
 * key that runs it cannot drift apart. Pure data: nothing here touches the DOM, so the e2e specs import it too.
 *
 * Keys: `Mod` is ⌘ on Apple platforms and Ctrl elsewhere (both on other platforms, which keeps ⌘ working in the
 * Linux test browser); `Printable` is any typed character without ⌘, Ctrl or Alt.
 *
 * `when` lists context keys, as VS Code's `when` clauses do, and every one must hold:
 *   editable    the key was pressed in a text field
 *   layer       a dialog, menu, listbox or popover is open
 *   desktop     the page runs in the Cairn desktop app
 *   fullscreen  an element is in full screen
 *
 * `menu` says what a desktop menu bar does with a binding's key: the command it sends the page (the handler then runs
 * as if the key reached it), or `shell` when the shell does the work itself (reload). In a shell that has a menu bar the
 * page leaves those keys to it, so each key has one path; a desktop build without one (the Tauri app before 12-11)
 * still gets them from the page. apps/tauri/src-tauri/src/menu.rs checks that its items carry the keys listed here.
 *
 * Several bindings may share a key (Escape): the handler that registered most recently, and whose `when` holds,
 * takes the key; a handler that returns `false` passes it on. That order holds across the capture and bubble phases.
 */

import type { DesktopMenuCommand } from '@cairn/shared';

export type KeyContext = 'editable' | 'layer' | 'desktop' | 'fullscreen';
export type WhenClause = KeyContext | `!${KeyContext}`;

export interface KeyBinding {
  readonly keys: readonly string[];
  readonly when: readonly WhenClause[];
  /** A held key repeats the command; otherwise auto-repeat is ignored. */
  readonly repeat?: boolean;
  /** The key keeps its default action (the typed character lands in the field it focused). */
  readonly native?: boolean;
  /**
   * Runs in the capture phase, before a base-ui primitive stops the key: an open tooltip takes Escape and stops it,
   * so a bubbling Escape binding would wait for a second press. Only for bindings whose `when` already yields to text
   * fields, layers and full screen.
   */
  readonly capture?: boolean;
  /** Source string (`t()`) naming the command in the shortcuts list; bindings without one are contextual. */
  readonly title?: string;
  /** What a desktop menu bar does with this key: the command it sends, or `shell` when it does the work itself. */
  readonly menu?: DesktopMenuCommand | 'shell';
}

// The desktop app's commands: the browser keeps their keys for itself (new window, find in page, reload, history), so
// they exist only in the desktop app.
const DESKTOP: readonly WhenClause[] = ['desktop'];
const VIEWER: readonly WhenClause[] = ['!editable', '!layer'];
// Escape on the page itself: a field, an open layer or full screen takes it first.
const PAGE_ESCAPE = { keys: ['Escape'], when: [...VIEWER, '!fullscreen'], capture: true } as const;

export const KEYMAP = {
  'search.toggle': { keys: ['Mod+K'], when: [], title: '全局搜索与命令面板' },
  'coordinator.open': { keys: ['Mod+J'], when: ['!editable'], title: '聚焦当前对话输入框' },
  'settings.open': { keys: ['Mod+,'], when: [], menu: 'settings', title: '打开设置' },
  'sidebar.toggle': { keys: ['Mod+\\'], when: [], title: '收起或展开侧边栏' },
  'task.new': { keys: ['Mod+N'], when: DESKTOP, menu: 'new-task', title: '新建任务' },
  'search.open': { keys: ['Mod+F'], when: DESKTOP, menu: 'search' },
  'page.reload': { keys: ['Mod+R'], when: DESKTOP, menu: 'shell' },
  'history.back': { keys: ['Mod+['], when: DESKTOP, menu: 'back' },
  'history.forward': { keys: ['Mod+]'], when: DESKTOP, menu: 'forward' },
  'host.change': { keys: [], when: DESKTOP, menu: 'change-host' },
  'artifact.zoomIn': { keys: ['Mod+=', 'Mod++'], when: VIEWER, repeat: true },
  'artifact.zoomOut': { keys: ['Mod+-', 'Mod+_'], when: VIEWER, repeat: true },
  'artifact.zoomFit': { keys: ['Mod+0'], when: VIEWER },
  'artifact.close': PAGE_ESCAPE,
  'artifact.closeHistory': PAGE_ESCAPE,
  'desktop.shrink': PAGE_ESCAPE,
  'task.back': PAGE_ESCAPE,
  'tasks.clearPicks': { keys: ['Escape'], when: [] },
  // Enabled only while a sidebar row is lifted, so it takes Escape ahead of fields and layers: the row drops back.
  'sidebar.cancelDrag': { keys: ['Escape'], when: [], capture: true },
  'selection.quote': { keys: ['Enter'], when: ['!editable'] },
  'selection.send': { keys: ['Mod+Enter', 'Ctrl+Enter'], when: ['!editable'] },
  'selection.dismiss': { keys: ['Escape'], when: ['!editable'] },
  'dialog.dismiss': { keys: ['Escape'], when: [] },
  'typing.focusField': { keys: ['Printable'], when: ['!editable'], native: true },
} as const satisfies Record<string, KeyBinding>;

export type KeyCommandId = keyof typeof KEYMAP;

export const KEY_COMMAND_IDS = Object.keys(KEYMAP) as KeyCommandId[];

export interface Chord {
  mod: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

export function parseChord(spec: string): Chord {
  const parts = spec.split('+');
  // `Mod++` ends in an empty part for the plus key itself.
  const key = spec.endsWith('++') ? '+' : (parts.at(-1) ?? '');
  const mods = new Set(parts.slice(0, spec.endsWith('++') ? -2 : -1));
  return {
    mod: mods.has('Mod'),
    ctrl: mods.has('Ctrl'),
    shift: mods.has('Shift'),
    alt: mods.has('Alt'),
    key,
  };
}

// The character a physical key types on a US layout, so ⌘K still matches on a layout whose K key types another
// letter, and the numeric keypad's + − 0 count as the row's.
const CODE_KEYS: Record<string, string> = {
  Backslash: '\\',
  Comma: ',',
  BracketLeft: '[',
  BracketRight: ']',
  Equal: '=',
  Minus: '-',
  Digit0: '0',
  Numpad0: '0',
  NumpadAdd: '+',
  NumpadSubtract: '-',
};

function codeKey(code: string): string | undefined {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  return CODE_KEYS[code];
}

export interface KeyEventLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function isApplePlatform(platform: string): boolean {
  return /Mac|iPhone|iPad/.test(platform);
}

function modDown(event: KeyEventLike, apple: boolean): boolean {
  return apple ? event.metaKey : event.metaKey || event.ctrlKey;
}

function isPrintable(event: KeyEventLike): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return (event.key.length === 1 && event.key !== ' ') || event.key === 'Process';
}

export function chordMatches(spec: string, event: KeyEventLike, apple: boolean): boolean {
  if (spec === 'Printable') return isPrintable(event);
  const chord = parseChord(spec);
  // Escape dismisses whatever modifiers are held.
  if (chord.key === 'Escape') return event.key === 'Escape';
  if (chord.ctrl) {
    if (!event.ctrlKey || event.metaKey || chord.alt !== event.altKey) return false;
  } else {
    if (chord.mod !== modDown(event, apple) || chord.alt !== event.altKey) return false;
    if (!chord.mod && (event.metaKey || event.ctrlKey)) return false;
  }
  const symbol = chord.key.length === 1 && !/^[A-Z]$/.test(chord.key);
  if (!symbol && chord.shift !== event.shiftKey) return false;
  const want = chord.key.toLowerCase();
  if (event.key.toLowerCase() === want) return true;
  return chord.mod && !event.shiftKey && codeKey(event.code) === want;
}

/** A binding's first key as the user reads it: `⌘K`, `⌘,`, `Ctrl+K`, `Esc`. */
export function chordLabel(spec: string, apple: boolean): string {
  if (spec === 'Escape') return 'Esc';
  const chord = parseChord(spec);
  const key = chord.key === 'Enter' ? '↵' : chord.key;
  const mods = [
    chord.mod && (apple ? '⌘' : 'Ctrl'),
    chord.ctrl && 'Ctrl',
    chord.alt && (apple ? '⌥' : 'Alt'),
    chord.shift && (apple ? '⇧' : 'Shift'),
  ].filter((part): part is string => typeof part === 'string');
  if (apple) return `${mods.join('')}${key}`;
  return [...mods, key].join('+');
}

/** The ARIA `aria-keyshortcuts` value for a binding's first key. */
export function chordAria(spec: string, apple: boolean): string {
  const chord = parseChord(spec);
  const named: Record<string, string> = {
    '\\': 'Backslash',
    ',': 'Comma',
    '[': 'BracketLeft',
    ']': 'BracketRight',
  };
  const key = named[chord.key] ?? chord.key;
  const mods = [
    chord.mod && (apple ? 'Meta' : 'Control'),
    chord.ctrl && 'Control',
    chord.alt && 'Alt',
    chord.shift && 'Shift',
  ].filter((part): part is string => typeof part === 'string');
  return [...mods, key].join('+');
}
