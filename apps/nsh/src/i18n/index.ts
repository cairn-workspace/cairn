import { enUS } from "./en-US";
import { type I18nKey, zhCN } from "./zh-CN";

export type AppLocale = "zh-CN" | "en-US";
export type { I18nKey };

const DICTS: Record<AppLocale, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  "en-US": enUS,
};

let activeLocale: AppLocale = "zh-CN";

export function resolveLocale(raw: string | null | undefined): AppLocale {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized.startsWith("en")) return "en-US";
  return "zh-CN";
}

export function getLocale(): AppLocale {
  return activeLocale;
}

export function setLocale(locale: AppLocale): void {
  activeLocale = locale;
}

export function tFor(
  locale: AppLocale,
  key: I18nKey,
  params?: Record<string, string | number>,
): string {
  const dict = DICTS[locale] ?? zhCN;
  let text: string = dict[key] ?? zhCN[key] ?? key;
  if (!params) return text;
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

export function t(key: I18nKey, params?: Record<string, string | number>): string {
  return tFor(activeLocale, key, params);
}
