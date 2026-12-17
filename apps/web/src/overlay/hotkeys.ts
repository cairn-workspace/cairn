import { isEditableTarget, useKeyCommand } from '../keymap/keymap.js';
import { setPlainSelection } from './plain-editor.js';
import { readPlainValue } from './plain-text.js';

export function isDraggingSortable(): boolean {
  return document.querySelector('[data-dragging="true"]') !== null;
}

type EscapeDetails = { cancel?: () => void; allowPropagation?: () => void; event?: Event };

export function cancelDialogEscape(details: EscapeDetails): void {
  details.cancel?.();
  details.allowPropagation?.();
}

export function keepDialogOnEscape(details: EscapeDetails, home: HTMLElement | null): boolean {
  const target = details.event?.target ?? null;
  const field =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
  const stays = isDraggingSortable() || (isEditableTarget(target) && field?.value !== '');
  if (!stays) return false;
  cancelDialogEscape(details);
  if (field !== null) home?.focus({ preventScroll: true });
  return true;
}

const COMPOSE_TARGET_ATTR = 'data-compose-target';

const BLOCKING_LAYER =
  '.overlay, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const blockingLayerOpen = (): boolean =>
  [...document.querySelectorAll(BLOCKING_LAYER)].some((el) => el.checkVisibility());

function isOnTop(el: HTMLElement): boolean {
  const box = el.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  const surface = el.closest('.composer, .chief-composer') ?? el;
  return hit !== null && surface.contains(hit);
}

function visibleComposeTarget(): HTMLElement | null {
  const usable = [...document.querySelectorAll<HTMLElement>(`[${COMPOSE_TARGET_ATTR}]`)].filter(
    (el) => el.isContentEditable && el.checkVisibility() && isOnTop(el),
  );
  return usable[0] ?? null;
}

/** A typed character with no field focused lands in `fieldNow()` unless `blocked()`; the key itself still types. */
export function useTypeToFocus(
  fieldNow: () => HTMLInputElement | HTMLTextAreaElement | HTMLElement | null,
  blocked: () => boolean,
): void {
  useKeyCommand('typing.focusField', () => {
    if (blocked()) return false;
    const field = fieldNow();
    if (field === null) return false;
    field.focus({ preventScroll: true });
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      const end = field.value.length;
      field.setSelectionRange(end, end);
    } else {
      setPlainSelection(field, readPlainValue(field).length);
    }
    return undefined;
  });
}

export function useTypeToCompose(): void {
  useTypeToFocus(visibleComposeTarget, blockingLayerOpen);
}
