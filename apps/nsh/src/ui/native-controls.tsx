import { nativeComponent, platform } from "nsh";

export const hasNativeControls = platform.os === "macos";

export const NativeSwitch = nativeComponent<{ checked: boolean; disabled?: boolean }, { change: { checked: boolean } }>("cairn.switch", {
  props: ["checked", "disabled"],
  events: ["change"],
});

export const NativeSpinner = nativeComponent<{ size: number }>("cairn.spinner", { props: ["size"] });

export const NativeDateField = nativeComponent<{ value: number; withDate?: boolean }, { change: { value: number } }>("cairn.date", {
  props: ["value", "withDate"],
  events: ["change"],
});

export const NativeScrollBar = nativeComponent<{ extent: number; offset: number; inset?: number }, { drag: { offset: number } }>(
  "cairn.scrollbar",
  { props: ["extent", "offset", "inset"], events: ["drag"] },
);

export const NativeSheet = nativeComponent<{ ready: boolean }>("cairn.sheet", { props: ["ready"] });

export const NativeWindowShadow = nativeComponent<{ shape: string }>("cairn.window-shadow", { props: ["shape"] });

export const NativeDockBadge = nativeComponent<{ label: string }>("cairn.dock-badge", { props: ["label"] });

export const NativeArrowPopover = nativeComponent<{ result: { ok: boolean; title: string; detail: string; nonce: number } | null }>("cairn.arrow-popover", {
  props: ["result"],
});
