import { platform, type ViewStyle } from "nsh";

const isMac = platform.os === "macos";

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
  floating: "shadow-lg",
  card: "shadow-xl",
} as const;

export type SurfacePreset =
  | "popover"
  | "toast"
  | "tooltip"
  | "menu"
  | "bar"
  | "composer"
  | "sheet"
  | "card"
  | "control"
  | "capsule"
  | "track"
  | "thumb";

const TOOLBAR_SHADOW = "0 3px 6px #00000005";
const THUMB_SHADOW = "0 1px 4px #0000001a";
const COMPOSER_SHADOW = "0 4px 12px #0000000d, 0 -8px 64px 8px #0000000d";
export const ATTACHMENT_CARD_SHADOW = "0 2px 6px #0f172a0a, 0 12px 26px #0f172a17";
export const ATTACHMENT_CARD_HOVER_SHADOW = "0 4px 10px #0f172a0f, 0 18px 34px #0f172a1f";
export const NOTICE_CARD_STYLE: ViewStyle = {
  borderRadius: 14,
  borderCurve: "continuous",
  boxShadow: "0 1px 4px #0000000a",
};
export const LUMINOUS_PILL_STYLE: ViewStyle = isMac
  ? {
      borderRadius: 15,
      borderCurve: "continuous",
      boxShadow: "inset 0 1px 0 #ffffffd9, 0 5px 18px #0000000c, 0 1px 2px #00000006",
    }
  : { borderRadius: 15, boxShadow: "inset 0 1px 0 #ffffffd9, 0 5px 18px #0000000c, 0 1px 2px #00000006" };

export interface LuminousPillPalette {
  bg: string;
  topGlow: string;
  dot: string;
  dotHalo: string;
  border: string;
}

export const LUMINOUS_PILL_TONES: Record<"ok" | "error" | "info", LuminousPillPalette> = {
  ok: {
    bg: "linear-gradient(180deg, #e5efeb 0%, #f0f5f3 32%, #fdfdfd 62%, #fdfdfd 100%)",
    topGlow: "#0d7a5842",
    dot: "#036a4f",
    dotHalo: "#036a4f2c",
    border: "border-[0.5px] border-[#d3dcd8]",
  },
  error: {
    bg: "linear-gradient(180deg, #f3e6e6 0%, #f9f2f2 34%, #fdfdfd 66%, #fdfdfd 100%)",
    topGlow: "#b91c1c38",
    dot: "#b91c1c",
    dotHalo: "#b91c1c28",
    border: "border-[0.5px] border-[#e2d1d1]",
  },
  info: {
    bg: "linear-gradient(180deg, #e8eaec 0%, #f3f4f5 34%, #fdfdfd 66%, #fdfdfd 100%)",
    topGlow: "#52525b26",
    dot: "#52525b",
    dotHalo: "#52525b1e",
    border: "border-[0.5px] border-[#dbdddf]",
  },
};

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous" }
    : { borderRadius: 20 },
  toast: LUMINOUS_PILL_STYLE,
  tooltip: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  menu: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  bar: isMac ? { glassEffect: "regular", borderRadius: 999 } : { borderRadius: 999 },
  composer: isMac
    ? { glassEffect: "regular interactive", borderRadius: 22, borderCurve: "continuous", boxShadow: COMPOSER_SHADOW }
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
  capsule: isMac
    ? { glassEffect: "regular interactive", borderRadius: 999, boxShadow: TOOLBAR_SHADOW }
    : { borderRadius: 999, boxShadow: TOOLBAR_SHADOW },
  track: { borderRadius: 999 },
  thumb: isMac
    ? { glassEffect: "clear interactive", borderRadius: 999, boxShadow: THUMB_SHADOW }
    : { borderRadius: 999, boxShadow: THUMB_SHADOW },
};

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "tooltip":
      return isMac ? "overflow-hidden" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "popover":
    case "menu":
    case "sheet":
      return isMac ? "overflow-hidden bg-popover/80" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "toast":
      return "overflow-hidden bg-[#fdfdfd]";
    case "composer":
      return isMac ? "" : "shadow-lg border-[0.5px] border-glass-border bg-popover/95";
    case "bar":
      return `${ELEVATION.floating} ${isMac ? "" : "border-[0.5px] border-glass-border bg-popover/95"}`;
    case "card":
      return "border-[0.5px] border-hairline bg-card overflow-hidden";
    case "control":
      return "border-[0.5px] border-hairline bg-background";
    case "capsule":
      return isMac ? "" : "bg-toolbar border-[0.5px] border-toolbar-ring";
    case "thumb":
      return isMac ? "" : "bg-toolbar-tab";
    case "track":
      return "bg-toolbar-track";
  }
}

export const HEATMAP_BG_CLASSES = [
  "bg-heat-0",
  "bg-heat-1",
  "bg-heat-2",
  "bg-heat-3",
  "bg-heat-4",
] as const;
