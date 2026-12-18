import type { MouseEvent, PointerEvent } from 'react';
import { hasBlockingLayer } from '../keymap/keymap.js';

const COLUMN_ATTR = 'data-compose-column';
const COLUMN = `[${COLUMN_ATTR}]`;

const NOT_BLANK =
  'a, button, input, textarea, select, label, summary, video, audio, img, svg, canvas, iframe, pre, code, [contenteditable], [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="slider"], [role="combobox"]';

const DRAG_SLOP_PX = 4;

let pressed: { column: HTMLElement; x: number; y: number } | null = null;

function hasOwnText(el: Element): boolean {
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '') return true;
  }
  return false;
}

function onScrollbar(event: MouseEvent<HTMLElement>, target: Element): boolean {
  if (!(target instanceof HTMLElement) || target.clientWidth === 0) return false;
  return (
    event.nativeEvent.offsetX >= target.clientWidth ||
    event.nativeEvent.offsetY >= target.clientHeight
  );
}

function isBlank(event: MouseEvent<HTMLElement>): boolean {
  const column = event.currentTarget;
  const target = event.target;
  if (!(target instanceof Element) || target.closest(COLUMN) !== column) return false;
  const hit = target.closest(NOT_BLANK);
  if (hit !== null && column.contains(hit)) return false;
  if (getComputedStyle(target).cursor === 'pointer') return false;
  return !hasOwnText(target) && !onScrollbar(event, target);
}

function plainPress(event: MouseEvent<HTMLElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function composerOf(column: HTMLElement): HTMLElement | null {
  const fields = column.querySelectorAll<HTMLElement>(
    '[data-slot="composer-input-row"] [data-compose-target]',
  );
  for (const field of fields) {
    if (field.closest(COLUMN) === column && field.isContentEditable && field.checkVisibility()) {
      return field;
    }
  }
  return null;
}

export const blankClickColumn = {
  [COLUMN_ATTR]: '',
  onPointerDown: (event: PointerEvent<HTMLElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest(COLUMN) !== event.currentTarget) return;
    pressed =
      event.pointerType === 'mouse' && plainPress(event) && isBlank(event) && !hasBlockingLayer()
        ? { column: event.currentTarget, x: event.clientX, y: event.clientY }
        : null;
  },
  onClick: (event: MouseEvent<HTMLElement>) => {
    const press = pressed;
    pressed = null;
    if (press === null || press.column !== event.currentTarget) return;
    if (event.defaultPrevented || event.detail > 1) return;
    if (!plainPress(event) || !isBlank(event)) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_SLOP_PX) return;
    if (document.getSelection()?.isCollapsed === false) return;
    const field = composerOf(event.currentTarget);
    if (field !== null && document.activeElement !== field) field.focus({ preventScroll: true });
  },
};
