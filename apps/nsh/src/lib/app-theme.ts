import type { Theme } from "nsh";
import { currentPlatformOs } from "./platform/index";
import baseTheme from "../../tokens.json";

export const WINDOWS_FONT_SANS = "Microsoft YaHei UI";

const PHONE_DARK_OVERRIDES: Record<string, string> = {
  background: "#080808",
  panel: "#080808",
  card: "#181818",
  sidebar: "#080808",
  "sidebar-tint": "#080808eb",
  "bubble-assistant": "#181818",
};

export function appTheme(os = currentPlatformOs()): Theme {
  const vars = (baseTheme as Theme).cssVars;
  const themeVars = os === "windows" ? { ...vars.theme, "font-sans": WINDOWS_FONT_SANS } : vars.theme;
  const phoneDark = os === "ios" || os === "android" ? PHONE_DARK_OVERRIDES : {};
  return {
    cssVars: {
      ...vars,
      ...(themeVars ? { theme: themeVars } : {}),
      light: { ...vars.light },
      dark: { ...vars.dark, ...phoneDark },
    },
  };
}
