import { platform, type ViewStyle } from "nsh";

const isMac = platform.os === "macos";

export const FLOATING_MOTION = {
  enterMs: 0,
  exitMs: 120,
  exitUnmountBufferMs: 135,
  exitEasing: "ease-out",
} as const;

export const TYPE_SCALE = {
  metric: "text-[22px] font-semibold leading-[26px]",
  title: "text-[16px] font-semibold leading-[22px]",
  body: "text-[13px] font-normal leading-[18px]",
  sub: "text-[12px] font-normal leading-[16px]",
  caption: "text-[11px] font-medium leading-[14px]",
} as const;

export type SurfacePreset =
  | "popover"
  | "tooltip"
  | "menu"
  | "sheet"
  | "card"
  | "control"
  | "capsule"
  | "navPill";

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous" }
    : { borderRadius: 20 },
  tooltip: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  menu: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  sheet: isMac
    ? { glassEffect: "regular", borderRadius: 22, borderCurve: "continuous" }
    : { borderRadius: 22 },
  card: isMac
    ? { borderRadius: 16, borderCurve: "continuous" }
    : { borderRadius: 16 },
  control: isMac
    ? { borderRadius: 9, borderCurve: "continuous" }
    : { borderRadius: 9 },
  capsule: isMac
    ? { glassEffect: "regular interactive", borderRadius: 999 }
    : { borderRadius: 999 },
  navPill: isMac
    ? { glassEffect: "regular interactive", borderRadius: 999 }
    : { borderRadius: 999 },
};

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "popover":
    case "tooltip":
    case "menu":
    case "sheet":
      return `border-[0.5px] border-glass-border overflow-hidden ${isMac ? "" : "bg-popover/95"}`;
    case "card":
      return "border-[0.5px] border-hairline bg-card overflow-hidden";
    case "control":
      return "border-[0.5px] border-hairline bg-background";
    case "capsule":
    case "navPill":
      return isMac ? "bg-transparent" : "border border-glass-border bg-glass-surface";
  }
}

export const HEATMAP_TOKEN_NAMES = [
  "heat-0",
  "heat-1",
  "heat-2",
  "heat-3",
  "heat-4",
] as const;

export const HEATMAP_BG_CLASSES = [
  "bg-heat-0",
  "bg-heat-1",
  "bg-heat-2",
  "bg-heat-3",
  "bg-heat-4",
] as const;
