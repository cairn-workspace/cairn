import { currentWindow, isAvailable, type WindowRef } from "nsh/desktop";

const NO_WINDOW = {
  id: "scene",
  state: () => null,
  titleBar: () => ({ left: 0, right: 0 }),
  on: () => () => {},
} as unknown as WindowRef;

export const hostWindow = (): WindowRef => (isAvailable ? currentWindow() : NO_WINDOW);
