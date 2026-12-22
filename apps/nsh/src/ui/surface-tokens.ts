import { platform, type ViewStyle } from "nsh";

const isMac = platform.os === "macos";

export const OPTION_ROW = {
  heightPx: 36,
  iconPx: 16,
  shape: "h-9 flex-row items-center rounded-[10px] px-2",
  label: "text-[13.5px] font-normal text-foreground",
  detail: "text-[12px] text-muted-foreground",
  heading: "text-[11px] text-muted-foreground",
} as const;

export const HOVER_FADE = "transition-colors duration-150 ease-out hover:duration-0 active:duration-0";

export const FILL = {
  selected: "bg-foreground/[0.1]",
  idle: `${HOVER_FADE} hover:bg-foreground/[0.055]`,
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
  | "question"
  | "sheet"
  | "card"
  | "control"
  | "capsule"
  | "track"
  | "thumb";

export const BADGE_EDGE = "inset 0 0.5px 0 #ffffff59, inset 0 0 0 0.5px #00000014, 0 0.5px 1px #00000029";
const TOOLBAR_SHADOW = "0 3px 6px #00000005";
const THUMB_SHADOW = "0 1px 4px #0000001a";
const COMPOSER_GLOW = "0 -8px 64px 8px #0000000d";
export const ATTACHMENT_CARD_SHADOW = "0 2px 6px #0f172a0a, 0 12px 26px #0f172a17";
export const ATTACHMENT_CARD_HOVER_SHADOW = "0 4px 10px #0f172a0f, 0 18px 34px #0f172a1f";
export const NOTICE_CARD_STYLE: ViewStyle = {
  borderRadius: 14,
  borderCurve: "continuous",
  boxShadow: "0 1px 4px #0000000a",
};
export const TOAST_GLOW_BG: Record<"ok" | "error" | "info", string> = {
  ok: "linear-gradient(90deg, #10914c1f 0%, #10914c08 34%, #10914c00 68%)",
  error: "linear-gradient(90deg, #dc26261c 0%, #dc262608 34%, #dc262600 68%)",
  info: "linear-gradient(90deg, #0000000e 0%, #00000004 34%, #00000000 68%)",
};

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous" }
    : { borderRadius: 20 },
  toast: isMac
    ? {
        glassEffect: "regular",
        borderRadius: 18,
        borderCurve: "continuous",
      }
    : { borderRadius: 18, boxShadow: "0 6px 24px #00000012, 0 1px 3px #00000008" },
  tooltip: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  menu: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  bar: isMac ? { glassEffect: "regular", borderRadius: 999 } : { borderRadius: 999 },
  composer: isMac
    ? { glassEffect: "regular interactive", borderRadius: 22, borderCurve: "continuous", boxShadow: COMPOSER_GLOW }
    : { borderRadius: 22 },
  question: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous" }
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
    ? { glassEffect: "regular interactive", borderRadius: 999 }
    : { borderRadius: 999, boxShadow: TOOLBAR_SHADOW },
  track: { borderRadius: 999 },
  thumb: isMac
    ? { glassEffect: "clear interactive", borderRadius: 999 }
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
      return isMac ? "overflow-hidden bg-popover/78" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "composer":
    case "question":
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
