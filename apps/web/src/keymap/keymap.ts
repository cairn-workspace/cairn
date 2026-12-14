import type { DesktopMenuCommand } from '@cairn/shared';
import { useLayoutEffect, useRef } from 'react';
import { isDesktopShell } from '../desktop-shell.js';
import {
  chordAria,
  chordLabel,
  chordMatches,
  isApplePlatform,
  KEY_COMMAND_IDS,
  KEYMAP,
  type KeyBinding,
  type KeyCommandId,
  type KeyContext,
} from './bindings.js';

/** Returns `false` to pass the key on to the next binding that wants it. */
export type KeyHandler = (event: KeyboardEvent | null) => unknown;

interface Registration {
  id: KeyCommandId;
  run: { current: KeyHandler };
}

// Newest first: the surface that opened last answers a shared key (Escape) before the ones under it.
const stack: Registration[] = [];

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

export const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && target.closest(EDITABLE) !== null;

const BLOCKING_LAYER = [
  '.overlay',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"][data-open]',
  '[data-testid="sidebar-peek"][data-open]',
].join(', ');

export function hasBlockingLayer(): boolean {
  return [...document.querySelectorAll(BLOCKING_LAYER)].some((el) => el.checkVisibility());
}

interface ShellMenuBridge {
  subscribe: (listener: (command: DesktopMenuCommand) => void) => () => void;
}

function shellMenu(): ShellMenuBridge | undefined {
  return (window as Window & { cairnDesktop?: { menu?: ShellMenuBridge } }).cairnDesktop?.menu;
}

function contextHolds(key: KeyContext, event: KeyboardEvent): boolean {
  switch (key) {
    case 'editable':
      return isEditableTarget(event.target);
    case 'layer':
      return hasBlockingLayer();
    case 'desktop':
      return isDesktopShell();
    case 'fullscreen':
      return document.fullscreenElement !== null;
  }
}

function whenHolds(id: KeyCommandId, event: KeyboardEvent): boolean {
  return KEYMAP[id].when.every((clause) =>
    clause.startsWith('!')
      ? !contextHolds(clause.slice(1) as KeyContext, event)
      : contextHolds(clause as KeyContext, event),
  );
}

function apple(): boolean {
  return typeof navigator !== 'undefined' && isApplePlatform(navigator.platform);
}

function dispatch(event: KeyboardEvent, capturing: boolean): void {
  if (event.defaultPrevented) return;
  // An IME keystroke reaches only the typing binding, which moves the composition into the field it focuses.
  const ime = event.isComposing || event.keyCode === 229;
  const onApple = apple();
  const menuBar = shellMenu() !== undefined;
  for (const registration of [...stack]) {
    const binding: KeyBinding = KEYMAP[registration.id];
    if (ime && !binding.keys.includes('Printable')) continue;
    if (event.repeat && binding.repeat !== true) continue;
    if (!binding.keys.some((spec) => chordMatches(spec, event, onApple))) continue;
    // The shell's menu bar carries this key and sends the command (or does the work) itself.
    if (binding.menu !== undefined && menuBar) continue;
    if (!whenHolds(registration.id, event)) continue;
    // The newest binding that wants the key decides the phase: a bubbling one is left for the bubble phase,
    // and a capturing one has already had its turn there.
    if ((binding.capture === true) !== capturing) {
      if (capturing) return;
      continue;
    }
    if (registration.run.current(event) === false) continue;
    if (binding.native !== true) event.preventDefault();
    return;
  }
  if (!capturing && bootSearchArmed && !ime && !event.repeat) {
    const searchToggle: KeyBinding = KEYMAP['search.toggle'];
    if (
      searchToggle.keys.some((spec) => chordMatches(spec, event, onApple)) &&
      whenHolds('search.toggle', event)
    ) {
      pendingBootSearch = !pendingBootSearch;
      event.preventDefault();
    }
  }
}

/** Runs a command as its key would, minus the key's context: the desktop menu bar and on-screen controls use it. */
export function runKeyCommand(id: KeyCommandId): boolean {
  const registration = stack.find((entry) => entry.id === id);
  if (registration === undefined) return false;
  return registration.run.current(null) !== false;
}

let installed = false;
let bootSearchArmed = false;
let pendingBootSearch = false;

export function armBootSearchShortcut(): void {
  bootSearchArmed = true;
  install();
}

export function consumeBootSearchShortcut(): boolean {
  bootSearchArmed = false;
  const pending = pendingBootSearch;
  pendingBootSearch = false;
  return pending;
}

function install(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('keydown', (event) => dispatch(event, true), true);
  window.addEventListener('keydown', (event) => dispatch(event, false));
  shellMenu()?.subscribe((command) => {
    const id = KEY_COMMAND_IDS.find((each) => (KEYMAP[each] as KeyBinding).menu === command);
    if (id !== undefined) runKeyCommand(id);
  });
}

/**
 * Supplies the handler for a binding in `KEYMAP` while `enabled`. Registering (re)places it on top, so the surface
 * shown last answers first; a new handler on every render keeps its place.
 */
export function useKeyCommand(id: KeyCommandId, handler: KeyHandler, enabled = true): void {
  const run = useRef(handler);
  run.current = handler;
  useLayoutEffect(() => {
    if (!enabled) return;
    install();
    const registration: Registration = { id, run };
    stack.unshift(registration);
    return () => {
      const at = stack.indexOf(registration);
      if (at !== -1) stack.splice(at, 1);
    };
  }, [id, enabled]);
}

/** Commands that have a key; a command only a menu sends (`host.change`) has no key to show. */
export type KeyedCommandId = {
  [K in KeyCommandId]: (typeof KEYMAP)[K]['keys'] extends readonly [] ? never : K;
}[KeyCommandId];

/** The key a control shows for a command: `⌘K` on a Mac, `Ctrl+K` elsewhere. */
export function keyLabel(id: KeyedCommandId): string {
  return chordLabel(KEYMAP[id].keys[0], apple());
}

/** The command's key for `aria-keyshortcuts`. */
export function keyAria(id: KeyedCommandId): string {
  return chordAria(KEYMAP[id].keys[0], apple());
}

/** The named commands this window answers, for the shortcuts list: desktop-only keys appear only in the desktop app. */
export function listedKeyCommands(): { id: KeyedCommandId; title: string }[] {
  return KEY_COMMAND_IDS.flatMap((id) => {
    const binding: KeyBinding = KEYMAP[id];
    if (binding.title === undefined || binding.keys.length === 0) return [];
    if (binding.when.includes('desktop') && !isDesktopShell()) return [];
    return [{ id: id as KeyedCommandId, title: binding.title }];
  });
}
