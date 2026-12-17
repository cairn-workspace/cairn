const QUIET_KEYS = new Set(['Escape', 'Shift', 'Control', 'Alt', 'Meta']);

// Chromium counts Escape as keyboard interaction and turns :focus-visible on
// for an element that was focused by a mouse click.
function isTextEntryTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const el = target as Partial<HTMLInputElement>;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = typeof el.type === 'string' ? el.type : '';
    return (
      type !== 'checkbox' &&
      type !== 'radio' &&
      type !== 'button' &&
      type !== 'submit' &&
      type !== 'reset' &&
      type !== 'range' &&
      type !== 'color' &&
      type !== 'file' &&
      type !== 'image'
    );
  }
  return (
    typeof el.closest === 'function' &&
    el.closest(
      '[data-compose-target], [contenteditable="true"], [contenteditable="plaintext-only"]',
    ) !== null
  );
}

export function trackPointerFocus(doc: Document = document): void {
  const root = doc.documentElement;
  doc.addEventListener(
    'pointerdown',
    () => {
      root.dataset.pointerFocus = '';
    },
    true,
  );
  doc.addEventListener(
    'keydown',
    (event) => {
      if (!QUIET_KEYS.has(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key !== 'Tab' && isTextEntryTarget(event.target)) return;
        delete root.dataset.pointerFocus;
      }
    },
    true,
  );
}
