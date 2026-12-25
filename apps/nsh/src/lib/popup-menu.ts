import { signal } from "nsh";
import { isAvailable, Menu, type MenuItem } from "nsh/desktop";
import { isPhone } from "./phone";

export type PopupItems = readonly (MenuItem | null | undefined | false)[];

export const phoneMenu = signal<PopupItems | null>(null);

export function popupMenu(items: PopupItems, at?: { x: number; y: number }) {
  if (isPhone) phoneMenu.set(items);
  else if (isAvailable) void Menu.popup(items, at);
}
