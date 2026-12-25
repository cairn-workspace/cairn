import { t } from "../i18n";

export const PROJECT_COLOR_VALUES = {
  gray: { light: "#7c7c80", dark: "#a1a1a6" },
  slate: { light: "#4f6d8f", dark: "#8fb0d6" },
  teal: { light: "#0b8a8f", dark: "#4cc9cf" },
  moss: { light: "#4b8b3b", dark: "#86c774" },
  amber: { light: "#c26a00", dark: "#f0a63a" },
  rose: { light: "#d63a5c", dark: "#ff7a95" },
  plum: { light: "#8a48b8", dark: "#c792ea" },
} as const;

export type ProjectColorName = keyof typeof PROJECT_COLOR_VALUES;

export const PROJECT_COLOR_LABELS: Record<ProjectColorName, string> = {
  get gray() {
    return t("projectColor.gray");
  },
  get slate() {
    return t("projectColor.slate");
  },
  get teal() {
    return t("projectColor.teal");
  },
  get moss() {
    return t("projectColor.moss");
  },
  get amber() {
    return t("projectColor.amber");
  },
  get rose() {
    return t("projectColor.rose");
  },
  get plum() {
    return t("projectColor.plum");
  },
};

export const PROJECT_COLOR_NAMES = Object.keys(PROJECT_COLOR_VALUES) as ProjectColorName[];

export function projectColorValue(color: string | null | undefined, dark: boolean): string | undefined {
  const entry = PROJECT_COLOR_VALUES[color as ProjectColorName];
  return entry ? (dark ? entry.dark : entry.light) : undefined;
}
