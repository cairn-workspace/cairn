import type { JSX } from 'nsh';

export type SlotName = 'sidebar' | 'thread' | 'composer';

const slots = new Map<SlotName, () => JSX.Element>();

export function registerSlot(name: SlotName, render: () => JSX.Element): void {
  slots.set(name, render);
}

export function slotFor(name: SlotName): (() => JSX.Element) | null {
  return slots.get(name) ?? null;
}
