interface FileLayerOpener {
  element: HTMLElement;
  twin: string | null;
  index: number;
}

let remembered: FileLayerOpener | null = null;
const REFIND_FRAMES = 30;

function twinSelectorOf(element: HTMLElement): string | null {
  const testId = element.getAttribute('data-testid');
  const label = element.getAttribute('aria-label');
  if (testId === null && label === null) return null;
  const self = [
    element.localName,
    testId === null ? '' : `[data-testid="${CSS.escape(testId)}"]`,
    label === null ? '' : `[aria-label="${CSS.escape(label)}"]`,
  ].join('');
  const row = element.closest('[data-item-index]')?.getAttribute('data-item-index');
  return row == null ? self : `[data-item-index="${CSS.escape(row)}"] ${self}`;
}

export function rememberFileLayerOpener(): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) {
    remembered = null;
    return;
  }
  const twin = twinSelectorOf(active);
  remembered = {
    element: active,
    twin,
    index: twin === null ? -1 : [...document.querySelectorAll(twin)].indexOf(active),
  };
}

function shownElementOf(opener: FileLayerOpener): HTMLElement | null {
  const element = opener.element.isConnected
    ? opener.element
    : opener.twin === null || opener.index < 0
      ? null
      : (document.querySelectorAll<HTMLElement>(opener.twin)[opener.index] ?? null);
  if (element === null || element.getClientRects().length === 0) return null;
  return element.closest('[inert]') === null ? element : null;
}

function focusOnceShown(opener: FileLayerOpener, frames: number): void {
  const element = shownElementOf(opener);
  if (element !== null) {
    element.focus({ preventScroll: true });
    return;
  }
  if (frames > 0) requestAnimationFrame(() => focusOnceShown(opener, frames - 1));
}

export function returnFocusToFileLayerOpener(): void {
  const opener = remembered;
  remembered = null;
  if (opener !== null) focusOnceShown(opener, REFIND_FRAMES);
}
