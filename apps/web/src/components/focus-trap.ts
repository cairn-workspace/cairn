const TABBABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  'iframe:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isVisibleTabbable(el: HTMLElement): boolean {
  if (el.tabIndex < 0) return false;
  if (el.hasAttribute('data-focus-guard')) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]') !== null) return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length > 0) return true;
  return el.offsetParent !== null;
}

export function getTabbableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(isVisibleTabbable);
}

export function trapDialogTab(
  root: HTMLElement,
  event: KeyboardEvent,
  hasLayerAbove: () => boolean,
  options?: { captureOutside?: boolean },
): void {
  if (event.key !== 'Tab' || hasLayerAbove()) return;
  const targetInRoot = event.target instanceof Node && root.contains(event.target);
  if (!targetInRoot && options?.captureOutside !== true) return;
  const tabbable = getTabbableElements(root);
  const first = tabbable[0];
  const last = tabbable[tabbable.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
    root.focus({ preventScroll: true });
    return;
  }
  const active = document.activeElement;
  if (active === null || !root.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && (active === first || active === root)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
