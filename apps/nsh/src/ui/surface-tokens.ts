import { platform, type ViewStyle } from "nsh";

const isMac = platform.os === "macos";

export const OPTION_ROW = {
  heightPx: 36,
  iconPx: 16,
  shape: "h-9 flex-row items-center rounded-[10px] px-2",
  label: "text-[13.5px] font-normal text-foreground",
  detail: "text-[13px] text-muted-foreground",
  heading: "text-[12px] text-muted-foreground",
  headingPx: 28,
  dividerPx: 17,
  divider: "mx-2 my-2 h-px bg-foreground/[0.08]",
} as const;

export const READING = "text-[14px] leading-[23px]";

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
  | "palette"
  | "toast"
  | "notice"
  | "pill"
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

export const FLOATING_SHADOW = [
  "0 1px 1px -1px #0000000d",
  "0 4px 2px -3px #0000000d",
  "0 8px 4px -6px #0000000d",
  "0 12px 40px -12px #0000001a",
  "0 24px 64px -24px #00000033",
].join(", ");
const TOOLBAR_SHADOW = "0 3px 6px #00000005";
const THUMB_SHADOW = "0 1px 4px #0000001a";
export const SLIDER_THUMB: ViewStyle = { backgroundColor: "#ffffff", borderRadius: 999, boxShadow: "0 0 0 0.5px #0000001f, 0 1px 3px #00000033" };
const COMPOSER_SHADOW = "0 2px 6px -2px #00000014, 0 8px 24px -6px #0000001a, 0 -4px 40px 4px #0000000d";
export const ATTACHMENT_CARD_SHADOW = "0 2px 6px #0f172a0a, 0 12px 26px #0f172a17";
export const ATTACHMENT_CARD_HOVER_SHADOW = "0 4px 10px #0f172a0f, 0 18px 34px #0f172a1f";
export function toastTint(color: string): ViewStyle {
  return { backgroundImage: `linear-gradient(180deg, ${color}16 0%, ${color}08 55%, ${color}02 100%)` };
}
export function toastGlassBloom(color: string): ViewStyle {
  return { backgroundImage: `linear-gradient(135deg, #ffffff55 0%, ${color}24 38%, ${color}12 72%, #ffffff30 100%)` };
}

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous" }
    : { borderRadius: 20 },
  palette: isMac
    ? { glassEffect: "regular", borderRadius: 20, borderCurve: "continuous", boxShadow: FLOATING_SHADOW }
    : { borderRadius: 20, boxShadow: FLOATING_SHADOW },
  toast: isMac ? { glassEffect: "regular", borderRadius: 15, borderCurve: "continuous" } : { borderRadius: 15 },
  notice: isMac ? { glassEffect: "regular", borderRadius: 13, borderCurve: "continuous" } : { borderRadius: 13 },
  pill: isMac ? { glassEffect: "regular", borderRadius: 999 } : { borderRadius: 999 },
  tooltip: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  menu: isMac
    ? { glassEffect: "regular", borderRadius: 14, borderCurve: "continuous" }
    : { borderRadius: 14 },
  bar: isMac ? { glassEffect: "regular", borderRadius: 999 } : { borderRadius: 999 },
  composer: isMac
    ? { glassEffect: "regular interactive", borderRadius: 20, borderCurve: "continuous", boxShadow: COMPOSER_SHADOW }
    : { borderRadius: 20 },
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

const GLASS_RIM_PX = 1;
function glassFillStyle(preset: SurfacePreset): ViewStyle {
  return {
    position: "absolute",
    top: GLASS_RIM_PX,
    left: GLASS_RIM_PX,
    right: GLASS_RIM_PX,
    bottom: GLASS_RIM_PX,
    borderRadius: (SURFACE_PRESETS[preset].borderRadius as number) - GLASS_RIM_PX,
    borderCurve: "continuous",
    pointerEvents: "none",
  };
}

export function glassFill(preset: SurfacePreset): { class: string; style: ViewStyle } | null {
  if (!isMac) return null;
  switch (preset) {
    case "popover":
    case "palette":
    case "menu":
    case "sheet":
      return { class: "bg-popover/80", style: glassFillStyle(preset) };
    case "toast":
    case "notice":
    case "pill":
      return { class: "bg-popover/85", style: glassFillStyle(preset) };
    case "composer":
      return { class: "bg-popover/75", style: glassFillStyle(preset) };
    default:
      return null;
  }
}

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "tooltip":
      return isMac ? "overflow-hidden" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "popover":
    case "palette":
    case "menu":
    case "sheet":
      return isMac ? "overflow-hidden" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "notice":
    case "pill":
      return isMac ? "" : "border-[0.5px] border-glass-border bg-popover/95";
    case "toast":
      return isMac ? "overflow-hidden" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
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
