import { platform, type Theme } from "nsh";
import baseTheme from "../../tokens.json";

export const WINDOWS_FONT_SANS = "'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif";

export type ColorSchemeId = "graphite" | "ocean" | "coral";

type Overrides = { light: Record<string, string>; dark: Record<string, string> };

export const COLOR_SCHEMES: { id: ColorSchemeId; label: string; swatch: string; overrides: Overrides }[] = [
  {
    id: "graphite",
    label: "石墨",
    swatch: "#3a3a3f",
    overrides: { light: {}, dark: {} },
  },
  {
    id: "ocean",
    label: "海蓝",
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
    label: "珊瑚",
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

export function colorSchemeTheme(id: ColorSchemeId, os = platform.os): Theme {
  const scheme = COLOR_SCHEMES.find((s) => s.id === id) ?? COLOR_SCHEMES[0]!;
  const vars = (baseTheme as Theme).cssVars;
  const themeVars = os === "windows" ? { ...vars.theme, "font-sans": WINDOWS_FONT_SANS } : vars.theme;
  return {
    cssVars: {
      ...vars,
      ...(themeVars ? { theme: themeVars } : {}),
      light: { ...vars.light, ...scheme.overrides.light },
      dark: { ...vars.dark, ...scheme.overrides.dark },
    },
  };
}
