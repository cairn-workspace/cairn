import type { ToastTone } from "../lib/toast";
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
export const REMOVE_SHADOW = "0 0 0 0.5px #0000001a, 0 1px 3px #0000001f";
export const VIEWER_CONTROL: { style: ViewStyle; class: string; plain: string } = isMac
  ? { style: { glassEffect: "clear interactive", borderRadius: 999 }, class: "hover:bg-white/[0.2] active:bg-white/[0.28]", plain: "" }
  : { style: { borderRadius: 999 }, class: "bg-white/[0.12] hover:bg-white/[0.2] active:bg-white/[0.28]", plain: "bg-white/[0.12]" };
export const SLIDER_THUMB: ViewStyle = { backgroundColor: "#ffffff", borderRadius: 999, boxShadow: "0 0 0 0.5px #0000001f, 0 1px 3px #00000033" };
const COMPOSER_SHADOW = "0 1px 8px -8px #0000001a, 0 4px 12px #0000000d, 0 -8px 64px 8px #0000000d";
export const ATTACHMENT_CARD_SHADOW = "0 2px 6px #0f172a0a, 0 12px 26px #0f172a17";
export const ATTACHMENT_CARD_HOVER_SHADOW = "0 4px 10px #0f172a0f, 0 18px 34px #0f172a1f";
export const TAKEOVER_COLORS = {
  light: { ink: [22, 22, 24], paper: [255, 255, 255], pill: [236, 236, 235], resting: [74, 74, 78], restingOnInk: [230, 230, 232] },
  dark: { ink: [244, 244, 245], paper: [24, 24, 27], pill: [44, 44, 46], resting: [190, 190, 194], restingOnInk: [74, 74, 78] },
} as const;
export const DOT_VIEWPORT_GROUND = "#484a4d";
export const DOT_VIEWPORT_SHADOW = "0 1px 2px #0f172a0a, 0 8px 24px #0f172a12";
export const MOBILE_BEZEL_SHADOW = "0 12px 32px #0f172a28, 0 2px 8px #0f172a14";
export const MOBILE_BEZEL_COLORS = {
  chassisTop: "#3d3f45",
  chassisMid: "#232429",
  chassisBottom: "#17181c",
  rimLight: "#ffffff44",
  rimMid: "#ffffff18",
  rimDark: "#00000080",
  innerBezel: "#0b0b0e",
  innerRing: "#ffffff16",
  antenna: "#ffffff1e",
  buttonTop: "#4b4d54",
  buttonBottom: "#26282e",
  buttonRim: "#ffffff30",
  screenGround: "#0c0d11",
  screenGlowTop: "#1f2533",
  screenGlowBottom: "#090a0e",
  screenPillBg: "#ffffff14",
  screenPillBorder: "#ffffff1f",
  cutoutFill: "#050507",
  cutoutBorder: "#ffffff16",
  lensOuter: "#151b2b",
  lensCore: "#2b4270",
  lensGlint: "#93c5fd66",
  statusInk: "#ffffff",
  statusMuted: "#ffffff88",
  statusSubtle: "#ffffff5c",
  batteryFill: "#34d399",
  homeIndicator: "#ffffff88",
  humanLockRim: "#38bdf8a6",
  agentLockRim: "#ffffff24",
} as const;
export type NoticeTone = ToastTone;

export const NOTICE_INK: Record<NoticeTone, { glow: string; dot: string; darkDot: string }> = {
  ok: { glow: "#615e57", dot: "#3f3f3c", darkDot: "#d6d3cd" },
  info: { glow: "#3b6ea5", dot: "#355d8a", darkDot: "#8fb4dc" },
  warn: { glow: "#b45309", dot: "#92400e", darkDot: "#f0a35e" },
  error: { glow: "#b91c1c", dot: "#991b1b", darkDot: "#f28b8b" },
};

const ellipse = (color: string, alpha: string): ViewStyle => ({
  position: "absolute",
  backgroundImage: `radial-gradient(ellipse closest-side, ${color}${alpha}, ${color}00)`,
});

export function noticeGlow(tone: NoticeTone): ViewStyle[] {
  const { glow } = NOTICE_INK[tone];
  return [
    { ...ellipse(glow, "56"), left: "5%", width: "90%", top: "-40%", height: "60%" },
    { ...ellipse(glow, "56"), left: "-50%", width: "200%", top: "-105%", height: "180%" },
  ];
}

const HALO_PX = 40;

export function noticeHalo(tone: NoticeTone, dotBox: number): ViewStyle {
  const at = (dotBox - HALO_PX) / 2;
  return { ...ellipse(NOTICE_INK[tone].glow, "4d"), left: at, top: at, width: HALO_PX, height: HALO_PX };
}

const GLASS: ViewStyle = { glassEffect: "regular interactive", borderCurve: "continuous" };

export const SURFACE_PRESETS: Record<SurfacePreset, ViewStyle> = {
  popover: isMac
    ? { ...GLASS, borderRadius: 20 }
    : { borderRadius: 20 },
  palette: isMac
    ? { ...GLASS, borderRadius: 20, boxShadow: FLOATING_SHADOW }
    : { borderRadius: 20, boxShadow: FLOATING_SHADOW },
  toast: isMac ? { ...GLASS, borderRadius: 15 } : { borderRadius: 15 },
  notice: isMac ? { ...GLASS, borderRadius: 13 } : { borderRadius: 13 },
  pill: isMac ? { ...GLASS, borderRadius: 999 } : { borderRadius: 999 },
  tooltip: isMac
    ? { ...GLASS, borderRadius: 14 }
    : { borderRadius: 14 },
  menu: isMac
    ? { ...GLASS, borderRadius: 14 }
    : { borderRadius: 14 },
  bar: isMac ? { ...GLASS, borderRadius: 999 } : { borderRadius: 999 },
  composer: isMac
    ? { ...GLASS, borderRadius: 18, boxShadow: COMPOSER_SHADOW }
    : { borderRadius: 18 },
  question: isMac
    ? { ...GLASS, borderRadius: 20 }
    : { borderRadius: 22 },
  sheet: isMac
    ? { ...GLASS, borderRadius: 22 }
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

const FLAT_PRESETS: ReadonlySet<SurfacePreset> = new Set(["card", "control", "track"]);

export function isGlassPreset(preset: SurfacePreset): boolean {
  return !FLAT_PRESETS.has(preset);
}

export function surfaceShellClass(preset: SurfacePreset): string {
  switch (preset) {
    case "tooltip":
      return isMac ? "" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "popover":
    case "palette":
    case "menu":
    case "sheet":
      return isMac ? "" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
    case "notice":
    case "pill":
      return isMac ? "" : "border-[0.5px] border-glass-border bg-popover/95";
    case "toast":
      return isMac ? "" : "overflow-hidden border-[0.5px] border-glass-border bg-popover/95";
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

export const APP_SHEET_SHADOW = `0 0 0 0.5px #0000001f, ${FLOATING_SHADOW}`;
export const SWITCH_THUMB_SHADOW = "0 1px 2px #00000033";
export const SHIMMER_MASK = "linear-gradient(90deg, #0000 0%, #000 50%, #0000 100%)";
export const THEME_PREVIEW_SHADOW = "0 1px 6px #00000033";
export const TRAFFIC_LIGHT_DOTS = ["#ff5f57", "#febc2e", "#28c840"] as const;
export const THEME_PREVIEW_LOOKS = {
  light: { desk: "linear-gradient(135deg, #d9d9d7, #a9a9a6)", side: "#f3f2f1", main: "#ffffff", line: "#d8d8d6", box: "#f1f1f0" },
  dark: { desk: "linear-gradient(135deg, #4a4a4c, #161617)", side: "#1f1f20", main: "#111113", line: "#4b4b4e", box: "#2a2a2c" },
} as const;
