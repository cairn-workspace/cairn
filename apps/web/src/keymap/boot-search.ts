import { chordMatches, isApplePlatform, KEYMAP, type KeyBinding } from './bindings.js';

let armed = false;
let pending = false;

function onBootKeydown(event: KeyboardEvent): void {
  if (!armed || event.defaultPrevented || event.repeat) return;
  const ime = event.isComposing || event.keyCode === 229;
  if (ime) return;
  const onApple = typeof navigator !== 'undefined' && isApplePlatform(navigator.platform);
  const searchToggle: KeyBinding = KEYMAP['search.toggle'];
  if (searchToggle.keys.some((spec) => chordMatches(spec, event, onApple))) {
    pending = !pending;
    event.preventDefault();
  }
}

export function armBootSearchShortcut(): void {
  if (armed || typeof window === 'undefined') return;
  armed = true;
  window.addEventListener('keydown', onBootKeydown);
}

export function consumeBootSearchShortcut(): boolean {
  if (armed && typeof window !== 'undefined') {
    window.removeEventListener('keydown', onBootKeydown);
  }
  armed = false;
  const wasPending = pending;
  pending = false;
  return wasPending;
}
