import { currentWindow, isAvailable, type WindowRef } from "nsh/desktop";

const noop = () => {};

const NO_WINDOW: WindowRef = {
  id: "scene",
  main: false,
  parent: null,
  state: () => null,
  titleBar: () => ({ left: 0, right: 0, height: 0 }),
  set: noop,
  show: noop,
  hide: noop,
  focus: noop,
  close: noop,
  minimize: noop,
  restore: noop,
  setMode: noop,
  setBounds: noop,
  setPlacement: noop,
  center: noop,
  requestAttention: noop,
  on: () => noop,
};

export const hostWindow = (): WindowRef => (isAvailable ? currentWindow() : NO_WINDOW);
