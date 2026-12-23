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

const TOOLBAR_SHADOW = "0 3px 6px #00000005";
const THUMB_SHADOW = "0 1px 4px #0000001a";
const COMPOSER_GLOW = "0 -8px 64px 8px #0000000d";
export const PEEK_SHADOW = "0 0 28px #0000001f, 1px 0 2px #0000000f";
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

export const LUMINOUS_PILL_HOVER_STYLE: ViewStyle = isMac
  ? {
      borderRadius: 15,
      borderCurve: "continuous",
      boxShadow: "inset 0 1px 0 #ffffffeb, 0 6px 20px #00000010, 0 1px 3px #00000008",
    }
  : { borderRadius: 15, boxShadow: "inset 0 1px 0 #ffffffeb, 0 6px 20px #00000010, 0 1px 3px #00000008" };

export const LUMINOUS_PILL_ACTION_STYLE: ViewStyle = isMac
  ? {
      height: 31,
      borderRadius: 8,
      borderCurve: "continuous",
      backgroundImage: "linear-gradient(180deg, #ffffff 0%, #f7f7f5 100%)",
      boxShadow: "inset 0 1px 0 #ffffff, 0 1px 2px #00000011, 0 0.5px 1px #0000000a",
    }
  : {
      height: 31,
      borderRadius: 8,
      backgroundImage: "linear-gradient(180deg, #ffffff 0%, #f7f7f5 100%)",
      boxShadow: "inset 0 1px 0 #ffffff, 0 1px 2px #00000011, 0 0.5px 1px #0000000a",
    };

export const LUMINOUS_PILL_ACTION_HOVER_STYLE: ViewStyle = {
  backgroundImage: "linear-gradient(180deg, #ffffff 0%, #f1f0ee 100%)",
  boxShadow: "inset 0 1px 0 #ffffff, 0 1.5px 3.5px #00000015, 0 0.5px 1px #0000000d",
};

export const LUMINOUS_PILL_ACTION_ACTIVE_STYLE: ViewStyle = {
  backgroundImage: "linear-gradient(180deg, #eeeeec 0%, #f5f5f3 100%)",
  boxShadow: "inset 0 1px 1.5px #00000014",
};

export interface LuminousPillPalette {
  bg: string;
  topGlow: string;
  dot: string;
  dotHalo: string;
  border: string;
  hoverBorder: string;
}

export const LUMINOUS_PILL_TONES: Record<"ok" | "info" | "warn" | "error", LuminousPillPalette> = {
  ok: {
    bg: "linear-gradient(180deg, #edeae5 0%, #f1efeb 14%, #f5f4f1 30%, #f9f9f8 48%, #fcfcfc 70%, #fdfdfd 100%)",
    topGlow: "#615e5756",
    dot: "#3f3f3c",
    dotHalo: "#3f3f3c36",
    border: "border-[0.5px] border-[#d6d3cd]",
    hoverBorder: "border-[0.5px] border-[#c8c4bd]",
  },
  info: {
    bg: "linear-gradient(180deg, #e8eef5 0%, #eef2f8 14%, #f3f6fa 30%, #f8fafc 48%, #fcfdfe 70%, #fdfdfd 100%)",
    topGlow: "#3b6ea558",
    dot: "#355d8a",
    dotHalo: "#3b6ea540",
    border: "border-[0.5px] border-[#cfd8e3]",
    hoverBorder: "border-[0.5px] border-[#bcc9d9]",
  },
  warn: {
    bg: "linear-gradient(180deg, #f4ece0 0%, #f7f1e7 14%, #faf5ee 30%, #fcf9f5 48%, #fefdfc 70%, #fdfdfd 100%)",
    topGlow: "#b4530954",
    dot: "#92400e",
    dotHalo: "#b453093c",
    border: "border-[0.5px] border-[#e0d2bc]",
    hoverBorder: "border-[0.5px] border-[#d4c2a6]",
  },
  error: {
    bg: "linear-gradient(180deg, #f4e8e8 0%, #f7eeee 14%, #f9f3f3 30%, #fcf8f8 48%, #fefcfc 70%, #fdfdfd 100%)",
    topGlow: "#b91c1c50",
    dot: "#991b1b",
    dotHalo: "#b91c1c3a",
    border: "border-[0.5px] border-[#dfc9c9]",
    hoverBorder: "border-[0.5px] border-[#d3b7b7]",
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
      return "overflow-hidden bg-[#fdfdfd]";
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
