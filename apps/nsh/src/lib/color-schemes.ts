import type { Theme } from "nsh";
import { currentPlatformOs } from "./platform/index";
import baseTheme from "../../tokens.json";
import { t } from "../i18n";

export const WINDOWS_FONT_SANS = "Microsoft YaHei UI";

export type ColorSchemeId = "graphite" | "ocean" | "coral";

type Overrides = { light: Record<string, string>; dark: Record<string, string> };

export const COLOR_SCHEMES: { id: ColorSchemeId; label: string; swatch: string; overrides: Overrides }[] = [
  {
    id: "graphite",
    get label() {
      return t("colorScheme.graphite");
    },
    swatch: "#3a3a3f",
    overrides: { light: {}, dark: {} },
  },
  {
    id: "ocean",
    get label() {
      return t("colorScheme.ocean");
    },
    swatch: "#0a7cff",
    overrides: {
      light: {
        primary: "#0a7cff",
        "primary-foreground": "#ffffff",
        accent: "#0a7cff",
        "accent-soft": "#e6f1ff",
        ring: "#0a7cff",
        "bubble-user": "#0a7cff",
        "bubble-user-foreground": "#ffffff",
      },
      dark: {
        primary: "#2f8fff",
        "primary-foreground": "#ffffff",
        accent: "#4ea1ff",
        "accent-soft": "#142640",
        ring: "#4ea1ff",
        "bubble-user": "#1f6fd6",
        "bubble-user-foreground": "#ffffff",
      },
    },
  },
  {
    id: "coral",
    get label() {
      return t("colorScheme.coral");
    },
    swatch: "#f2555a",
    overrides: {
      light: {
        primary: "#f2555a",
        "primary-foreground": "#ffffff",
        accent: "#e5484d",
        "accent-soft": "#fdecec",
        ring: "#f2555a",
        "bubble-user": "#fdecec",
        "bubble-user-foreground": "#2b1617",
      },
      dark: {
        primary: "#ff6369",
        "primary-foreground": "#ffffff",
        accent: "#ff6369",
        "accent-soft": "#3a1d1f",
        ring: "#ff6369",
        "bubble-user": "#3a2224",
        "bubble-user-foreground": "#f8eaea",
      },
    },
  },
];

const PHONE_DARK_OVERRIDES: Record<string, string> = {
  background: "#080808",
  panel: "#080808",
  card: "#181818",
  sidebar: "#080808",
  "sidebar-tint": "#080808eb",
  "bubble-assistant": "#181818",
};

export function colorSchemeTheme(id: ColorSchemeId, os = currentPlatformOs()): Theme {
  const scheme = COLOR_SCHEMES.find((s) => s.id === id) ?? COLOR_SCHEMES[0]!;
  const vars = (baseTheme as Theme).cssVars;
  const themeVars = os === "windows" ? { ...vars.theme, "font-sans": WINDOWS_FONT_SANS } : vars.theme;
  const phoneDark = os === "ios" || os === "android" ? PHONE_DARK_OVERRIDES : {};
  return {
    cssVars: {
      ...vars,
      ...(themeVars ? { theme: themeVars } : {}),
      light: { ...vars.light, ...scheme.overrides.light },
      dark: { ...vars.dark, ...phoneDark, ...scheme.overrides.dark },
    },
  };
}
