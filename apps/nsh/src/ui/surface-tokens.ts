import { isPhone } from "../lib/phone";
import { hasDesktopWindowMaterial, usesMacWindowChrome } from "../lib/platform/index";
import type { ToastTone } from "../lib/toast";
import { colorScheme, platform, token, type ViewStyle } from "nsh";
import type { Backdrop } from "nsh/desktop";
import { TYPE } from "./typography-tokens";

export type GlassMaterial = "liquid" | "blur" | "opaque";

export function resolveGlassMaterial(
  os: string = platform.os,
  version: string = platform.version,
): GlassMaterial {
  const major = Number.parseInt(version, 10);
  if (os === "macos" || os === "ios") {
    return Number.isNaN(major) || major <= 0 || major >= 26 ? "liquid" : "blur";
  }
  if (os === "android") {
    if (Number.isNaN(major)) return "opaque";
    return major >= 33 ? "liquid" : major >= 31 ? "blur" : "opaque";
  }
  if (os === "linux") return "opaque";
  return "blur";
}

const isMac = usesMacWindowChrome();
export const glassMaterial: GlassMaterial = resolveGlassMaterial();
const hasGlass = glassMaterial === "liquid";

export const OPTION_ROW = {
  heightPx: isPhone ? 44 : 36,
  iconPx: 16,
  shape: `${isPhone ? "h-11" : "h-9"} flex-row items-center rounded-[10px] first:rounded-t-[12px] last:rounded-b-[12px] px-2`,
  label: "text-[14px] font-normal text-foreground",
  detail: "text-[13px] text-muted-foreground",
  heading: "text-[12px] text-muted-foreground",
  headingPx: 28,
  dividerPx: 17,
  divider: "mx-2 my-2 h-px bg-foreground/[0.08]",
} as const;

export const READING = TYPE.reading;

export const TEXT_SELECTION_CLASS = "selection:bg-selection";
export const EDITOR_SELECTION_CLASS = "bg-selection";
export const textSelectionStyle = () => ({ selectionColor: token("selection") });

export const HOVER_FADE = "transition-colors duration-150 ease-out hover:duration-0 active:duration-0";

export const INTERACTION_CURSOR = {
  nativeChrome: "default",
  media: "pointer",
  link: "pointer",
  resizeCol: "col-resize",
} as const;

export const MEDIA_HOVER_CLASS = "hover:bg-foreground/[0.055] active:bg-foreground/[0.14]";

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
const THUMB_SHADOW = "0 1px 4px #0000001a";
export const REMOVE_SHADOW = "0 0 0 0.5px #0000001a, 0 1px 3px #0000001f";
export const VIEWER_CONTROL: { style: ViewStyle; class: string; plain: string } = hasGlass
  ? { style: { glassEffect: "clear interactive", borderRadius: 999 }, class: "hover:bg-white/[0.2] active:bg-white/[0.28]", plain: "" }
  : { style: { borderRadius: 999 }, class: "bg-white/[0.12] hover:bg-white/[0.2] active:bg-white/[0.28]", plain: "bg-white/[0.12]" };
export const SLIDER_THUMB: ViewStyle = { backgroundColor: "#ffffff", borderRadius: 999, boxShadow: "0 0 0 0.5px #0000001f, 0 1px 3px #00000033" };
const COMPOSER_SHADOW = "0 1px 8px -8px #0000001a, 0 4px 12px #0000000d, 0 -8px 64px 8px #0000000d";
export const ATTACHMENT_CARD_SHADOW = "0 2px 6px #0f172a0a, 0 12px 26px #0f172a17";
export const ATTACHMENT_CARD_HOVER_SHADOW = "0 4px 10px #0f172a0f, 0 18px 34px #0f172a1f";
export const TAKEOVER_COLORS = {
  light: { frame: [0, 122, 255], ink: [22, 22, 24], paper: [255, 255, 255], pill: [236, 236, 235], resting: [74, 74, 78], restingOnInk: [255, 255, 255] },
  dark: { frame: [10, 132, 255], ink: [244, 244, 245], paper: [24, 24, 27], pill: [44, 44, 46], resting: [190, 190, 194], restingOnInk: [12, 12, 14] },
} as const;
export const DOT_VIEWPORT_GROUND = "#484a4d";
export const DOT_VIEWPORT_SHADOW = "0 1px 2px #0f172a0a, 0 8px 24px #0f172a12";
export const MOBILE_BEZEL_COLORS = {
  chassisTop: "#52535a",
  chassisMid: "#2c2d33",
  chassisBottom: "#1b1c20",
  rimLight: "#ffffff54",
  rimMid: "#ffffff20",
  rimDark: "#00000070",
  innerBezel: "#09090b",
  innerRing: "#ffffff12",
  antenna: "#ffffff24",
  buttonTop: "#5b5c63",
  buttonBottom: "#2b2c32",
  buttonRim: "#ffffff38",
  screenGround: "#0a0b0e",
  screenGlowTop: "#1c2230",
  screenGlowBottom: "#090a0d",
  screenPillBg: "#ffffff14",
  screenPillBorder: "#ffffff1f",
  cutoutFill: "#040406",
  cutoutBorder: "#ffffff14",
  lensOuter: "#141a29",
  lensCore: "#28406e",
  lensGlint: "#93c5fd66",
  statusInk: "#ffffff",
  statusMuted: "#ffffff88",
  statusSubtle: "#ffffff5c",
  batteryFill: "#34d399",
  homeIndicator: "#ffffff88",
} as const;
export type NoticeTone = ToastTone;

const NOTICE_INK: Record<NoticeTone, { glow: string; light: string; dark: string }> = {
  ok: { glow: "#615e57", light: "#006046", dark: "#34d399" },
  info: { glow: "#3b6ea5", light: "#355d8a", dark: "#8fb4dc" },
  warn: { glow: "#b45309", light: "#92400e", dark: "#f0a35e" },
  error: { glow: "#b91c1c", light: "#991b1b", dark: "#f28b8b" },
};

export const TALK_GLOW: ViewStyle = {
  backgroundImage: `radial-gradient(ellipse closest-side, ${NOTICE_INK.info.glow}66, ${NOTICE_INK.info.glow}2e 45%, ${NOTICE_INK.info.glow}00)`,
};

export const noticeInk = (tone: NoticeTone): string => NOTICE_INK[tone][colorScheme() === "dark" ? "dark" : "light"];

const hasWindowMaterial = hasDesktopWindowMaterial();
export const WINDOW_BACKDROP: Backdrop = hasWindowMaterial ? "sidebar" : "none";
export const SIDEBAR_GROUND = hasWindowMaterial ? "bg-sidebar-tint" : "bg-sidebar";

const BEHIND_GLASS = "blur(24px) saturate(1.8)";
const GLASS_EDGE = "0 0 0 0.5px #00000026, 0 3px 12px -3px #0000001f";
const GLASS: ViewStyle = hasGlass
  ? { glassEffect: "regular interactive", backdropFilter: BEHIND_GLASS, borderCurve: "continuous" }
  : {};

export function floatingGlassEdgeShadow(dark: boolean): string {
  // In dark mode the light highlight must be inset so glass does not refract it into bright smears.
  return dark
    ? "0 0 0 0.5px rgba(0, 0, 0, 0.48), 0 6px 20px rgba(0, 0, 0, 0.42), inset 0 0 0 0.5px rgba(255, 255, 255, 0.14)"
    : "0 0 0 0.5px rgba(0, 0, 0, 0.16), 0 6px 20px rgba(0, 0, 0, 0.10)";
}

const FLOATING_GLASS_TINTS: Partial<Record<SurfacePreset, { light: string; dark: string }>> = {
  composer: { light: "rgba(255, 255, 255, 0.32)", dark: "rgba(14, 18, 24, 0.58)" },
  menu: { light: "rgba(255, 255, 255, 0.34)", dark: "rgba(37, 37, 39, 0.42)" },
  notice: { light: "rgba(255, 255, 255, 0.34)", dark: "rgba(37, 37, 39, 0.42)" },
  tooltip: { light: "rgba(255, 255, 255, 0.38)", dark: "rgba(37, 37, 39, 0.46)" },
  popover: { light: "rgba(255, 255, 255, 0.44)", dark: "rgba(37, 37, 39, 0.50)" },
  palette: { light: "rgba(255, 255, 255, 0.44)", dark: "rgba(37, 37, 39, 0.52)" },
  sheet: { light: "rgba(255, 255, 255, 0.48)", dark: "rgba(37, 37, 39, 0.54)" },
  question: { light: "rgba(255, 255, 255, 0.44)", dark: "rgba(37, 37, 39, 0.54)" },
  pill: { light: "rgba(255, 255, 255, 0.42)", dark: "rgba(28, 28, 30, 0.44)" },
  capsule: { light: "rgba(255, 255, 255, 0.42)", dark: "rgba(28, 28, 30, 0.44)" },
  bar: { light: "rgba(255, 255, 255, 0.42)", dark: "rgba(28, 28, 30, 0.44)" },
};

function blurFillAlpha(os: string, base: number): number {
  return os === "windows" ? 0.96 : base;
}

export function floatingGlassSurfaceStyle(
  preset: SurfacePreset,
  dark: boolean = colorScheme() === "dark",
  material: GlassMaterial = glassMaterial,
  os: string = platform.os,
): ViewStyle {
  if (!isGlassPreset(preset) || preset === "thumb") return {};
  const boxShadow = floatingGlassEdgeShadow(dark);
  const tint = FLOATING_GLASS_TINTS[preset] ?? {
    light: "rgba(255, 255, 255, 0.34)",
    dark: "rgba(14, 18, 24, 0.55)",
  };
  switch (material) {
    case "liquid":
      return {
        backgroundColor: "transparent",
        borderWidth: 0,
        glassTintColor: dark ? tint.dark : tint.light,
        boxShadow,
      };
    case "blur": {
      const alpha = blurFillAlpha(os, 0.78);
      return {
        backgroundColor: dark ? `rgba(28, 28, 30, ${alpha})` : `rgba(255, 255, 255, ${alpha})`,
        borderWidth: 0,
        backdropFilter: "blur(24px) saturate(1.6)",
        boxShadow,
      };
    }
    case "opaque":
      return {
        backgroundColor: dark ? "#252527" : "#ffffff",
        borderWidth: 0,
        boxShadow,
      };
  }
}

export const glassOverPage = (
  dark: boolean = colorScheme() === "dark",
  material: GlassMaterial = glassMaterial,
): ViewStyle =>
  material === "liquid"
    ? {
        glassEffect: "regular interactive",
        backgroundColor: "transparent",
        borderWidth: 0,
        borderCurve: "continuous",
        glassTintColor: dark ? "rgba(28, 28, 30, 0.52)" : "rgba(255, 255, 255, 0.36)",
      }
    : {};

export const popoverGlassStyle = (
  dark: boolean = colorScheme() === "dark",
  material: GlassMaterial = glassMaterial,
  os: string = platform.os,
): ViewStyle => {
  const boxShadow = floatingGlassEdgeShadow(dark);
  switch (material) {
    case "liquid":
      return {
        backgroundColor: "transparent",
        borderWidth: 0,
        glassTintColor: dark ? "rgba(37, 37, 39, 0.50)" : "rgba(255, 255, 255, 0.44)",
        boxShadow,
      };
    case "blur": {
      const alpha = blurFillAlpha(os, 0.78);
      return {
        backgroundColor: dark ? `rgba(37, 37, 39, ${alpha})` : `rgba(255, 255, 255, ${alpha})`,
        borderWidth: 0,
        backdropFilter: "blur(24px) saturate(1.6)",
        boxShadow,
      };
    }
    case "opaque":
      return {
        backgroundColor: dark ? "#252527" : "#ffffff",
        borderWidth: 0,
        boxShadow,
      };
  }
};

export const mediaOverlayGlassStyle = (
  dark: boolean = colorScheme() === "dark",
  material: GlassMaterial = glassMaterial,
  os: string = platform.os,
): ViewStyle => {
  const boxShadow = floatingGlassEdgeShadow(dark);
  switch (material) {
    case "liquid":
      return {
        glassEffect: "regular interactive",
        backgroundColor: "transparent",
        borderWidth: 0,
        glassTintColor: dark ? "rgba(28, 28, 30, 0.62)" : "rgba(255, 255, 255, 0.62)",
        borderCurve: "continuous",
        boxShadow,
      };
    case "blur": {
      const alpha = blurFillAlpha(os, 0.78);
      return {
        backgroundColor: dark ? `rgba(28, 28, 30, ${alpha})` : `rgba(255, 255, 255, ${alpha})`,
        borderWidth: 0,
        backdropFilter: "blur(24px) saturate(1.6)",
        borderCurve: "continuous",
        boxShadow,
      };
    }
    case "opaque":
      return {
        backgroundColor: dark ? "#1c1c1e" : "#ffffff",
        borderWidth: 0,
        borderCurve: "continuous",
        boxShadow,
      };
  }
};

export function phoneSheetPopupStyle(opts: {
  fullHeight: boolean;
  dark: boolean;
  hasCustomSurface: boolean;
  material?: GlassMaterial;
}): ViewStyle {
  if (opts.hasCustomSurface) return {};
  const material = opts.material ?? glassMaterial;
  if (material === "liquid" && !opts.fullHeight) {
    return {
      backgroundColor: opts.dark ? "rgba(28, 28, 30, 0.60)" : "rgba(255, 255, 255, 0.50)",
    };
  }
  return {
    backgroundColor: opts.dark ? PHONE_HIG_DARK.card : "#ffffff",
  };
}

export const GLASS_PANE: { system: boolean; edge: string; frosted: ViewStyle; scrim: ViewStyle; lens: Record<"light" | "dark", Record<string, number | string>> } = {
  system: hasGlass,
  edge: GLASS_EDGE,
  frosted: {
    backdropFilter: "blur(9px) saturate(1.8)",
    boxShadow: "inset 0 0.75px 0 #ffffff52, inset 0 -0.5px 0 #ffffff29, inset 0 0 0 0.5px #ffffff17",
  },
  scrim: {
    backdropFilter: "blur(11px)",
  },
  lens: {
    light: { tint: "#fafafa80", frost: 6, bend: 26, band: 16, rich: 1.7, gleam: 0.85 },
    dark: { tint: "#32323375", frost: 6, bend: 26, band: 16, rich: 1.7, gleam: 0.42 },
  },
};

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: { ...GLASS, borderRadius: 20, ...(isMac ? {} : { boxShadow: FLOATING_SHADOW }) },
  palette: { ...GLASS, borderRadius: 20, boxShadow: FLOATING_SHADOW },
  notice: { ...GLASS, borderRadius: 13 },
  pill: { ...GLASS, borderRadius: 999 },
  tooltip: { ...GLASS, borderRadius: 14 },
  menu: { ...GLASS, borderRadius: 14 },
  bar: { ...GLASS, borderRadius: 999 },
  composer: { ...GLASS, borderRadius: 18, boxShadow: COMPOSER_SHADOW },
  // Interactive glass keeps or loses its system edge by chance when it arrives in motion, so this one is still and `surfaceShellClass` draws the edge.
  question: { ...GLASS, ...(hasGlass ? { glassEffect: "regular" as const } : {}), borderRadius: 20 },
  sheet: { ...GLASS, borderRadius: 22 },
  card: { borderRadius: 16, borderCurve: "continuous" },
  control: { borderRadius: 9, borderCurve: "continuous" },
  capsule: { ...GLASS, borderRadius: 999 },
  track: { borderRadius: 999 },
  thumb: hasGlass
    ? { glassEffect: "regular interactive", borderRadius: 999 }
    : { borderRadius: 999, boxShadow: THUMB_SHADOW },
};

const FLAT_PRESETS: ReadonlySet<SurfacePreset> = new Set(["card", "control", "track"]);

export function isGlassPreset(preset: SurfacePreset): boolean {
  return !FLAT_PRESETS.has(preset);
}

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "tooltip":
    case "popover":
    case "palette":
    case "menu":
    case "sheet":
      return hasGlass ? "" : "overflow-hidden";
    case "notice":
    case "pill":
    case "composer":
    case "capsule":
      return "";
    case "question":
      return "";
    case "bar":
      return ELEVATION.floating;
    case "card":
      return "border-[0.5px] border-hairline bg-card overflow-hidden";
    case "control":
      return "border-[0.5px] border-hairline bg-background";
    case "thumb":
      return hasGlass ? "" : "bg-toolbar-tab";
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

export const APP_SHEET_SHADOW = `0 0 0 0.5px #0000001f, ${FLOATING_SHADOW}`;
export const SWITCH_THUMB_SHADOW = "0 1px 2px #00000033";
export const SHIMMER_MASK = "linear-gradient(90deg, #0000 0%, #000 50%, #0000 100%)";
export const THEME_PREVIEW_SHADOW = "0 1px 6px #00000033";
export const ONBOARDING_HERO_BADGE_SHADOW = "0 2px 10px #0f172a12";
export const ONBOARDING_HERO_RING_SHADOW = "0 6px 20px #0f172a0d";
export const TRAFFIC_LIGHT_DOTS = ["#ff5f57", "#febc2e", "#28c840"] as const;
export const THEME_PREVIEW_LOOKS = {
  light: { desk: "linear-gradient(135deg, #d9d9d7, #a9a9a6)", side: "#f3f2f1", main: "#ffffff", line: "#d8d8d6", box: "#f1f1f0" },
  dark: { desk: "linear-gradient(135deg, #4a4a4c, #161617)", side: "#1f1f20", main: "#111113", line: "#4b4b4e", box: "#2a2a2c" },
} as const;
export const PHONE_HIG_DARK = {
  canvas: "#000000",
  card: "#1C1C1E",
  elevated: "#2C2C2E",
  grabber: "#5A5A5E",
  hairline: "rgba(255,255,255,0.12)",
} as const;

export const PHONE_TAB_DOCK_COLORS = {
  light: {
    canvas: "#ffffff",
    dockBg: "#f3f2f1f2",
    dockBorder: "#00000014",
    activePillBg: "#ffffff",
    activePillBorder: "#00000010",
    composeBg: "#f3f2f1f2",
    composeBorder: "#00000014",
  },
  dark: {
    canvas: "#000000",
    dockBg: "#1C1C1E",
    dockBorder: "#ffffff18",
    activePillBg: "#2C2C2E",
    activePillBorder: "#ffffff1a",
    composeBg: "#1C1C1E",
    composeBorder: "#ffffff18",
  },
} as const;

export const phoneTabDockPalette = () =>
  PHONE_TAB_DOCK_COLORS[colorScheme() === "dark" ? "dark" : "light"];

export const phoneCanvasStyle = (): ViewStyle =>
  isPhone && colorScheme() === "dark" ? { backgroundColor: PHONE_TAB_DOCK_COLORS.dark.canvas } : {};
