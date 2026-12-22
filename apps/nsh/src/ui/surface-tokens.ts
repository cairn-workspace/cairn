import { platform, type ViewStyle } from "nsh";

const isMac = platform.os === "macos";

export const TYPE_SCALE = {
  metric: "text-[22px] font-semibold leading-[26px]",
  title: "text-[16px] font-semibold leading-[22px]",
  body: "text-[13px] font-normal leading-[18px]",
  sub: "text-[12px] font-normal leading-[16px]",
  caption: "text-[11px] font-medium leading-[14px]",
} as const;

export const OPTION_ROW = {
  heightPx: 36,
  iconPx: 15,
  shape: "h-9 flex-row items-center rounded-[10px] px-2",
  label: "text-[13.5px] font-normal text-foreground",
  detail: "text-[12px] text-muted-foreground",
  heading: "text-[11px] text-muted-foreground",
} as const;

export const FILL = {
  selected: "bg-foreground/[0.1]",
  idle: "hover:bg-foreground/[0.055]",
  pressed: "bg-foreground/[0.14]",
} as const;

export const ELEVATION = {
  control: "shadow-sm",
  floating: "shadow-lg",
  card: "shadow-xl",
} as const;

export type SurfacePreset =
  | "popover"
  | "tooltip"
  | "menu"
  | "bar"
  | "composer"
  | "sheet"
  | "card"
  | "control"
  | "capsule"
  | "navPill"
  | "track";

const TOOLBAR_SHADOW = "0 1px 2px #0000000a, 0 2px 8px #0000000a";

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
  bar: isMac ? { glassEffect: "regular", borderRadius: 999 } : { borderRadius: 999 },
  composer: isMac
    ? { glassEffect: "regular", borderRadius: 22, borderCurve: "continuous" }
    : { borderRadius: 22 },
  sheet: isMac
    ? { glassEffect: "regular", borderRadius: 22, borderCurve: "continuous" }
    : { borderRadius: 22 },
  card: isMac
    ? { borderRadius: 16, borderCurve: "continuous" }
    : { borderRadius: 16 },
  control: isMac
    ? { borderRadius: 9, borderCurve: "continuous" }
    : { borderRadius: 9 },
  capsule: { borderRadius: 999, boxShadow: TOOLBAR_SHADOW },
  navPill: { borderRadius: 999, boxShadow: TOOLBAR_SHADOW },
  track: { borderRadius: 999 },
};

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "popover":
    case "tooltip":
    case "menu":
    case "sheet":
      return isMac ? "overflow-hidden" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "bar":
    case "composer":
      return `${ELEVATION.floating} ${isMac ? "" : "border-[0.5px] border-glass-border bg-popover/95"}`;
    case "card":
      return "border-[0.5px] border-hairline bg-card overflow-hidden";
    case "control":
      return "border-[0.5px] border-hairline bg-background";
    case "capsule":
    case "navPill":
      return "bg-toolbar border-[0.5px] border-toolbar-ring";
    case "track":
      return "bg-toolbar-track";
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
