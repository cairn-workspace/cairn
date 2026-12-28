import { effect, localeSettings, signal, Storage, untracked } from "nsh";
import { patchUserLocale } from "../../api/auth-and-machines";
import { type AppLocale, bindLocaleStore, resolveLocale, setLocale } from "../../i18n";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { bootstrapData, hostConfig } from "./state";

const activeLocale = signal<AppLocale>("zh-CN");
bindLocaleStore(
  () => activeLocale(),
  (locale) => activeLocale.set(locale),
);

export type LanguageChoice = "system" | AppLocale;

export const LANGUAGE_CHOICES: readonly LanguageChoice[] = ["system", "zh-CN", "en-US"];

export const languageChoice = signal<LanguageChoice>("system");

function systemLocale(): AppLocale {
  const known = localeSettings().languages.find((tag) => /^(?:zh|en)\b/i.test(tag));
  return known ? resolveLocale(known) : "en-US";
}

const chosenLocale = (): AppLocale => {
  const choice = languageChoice();
  return choice === "system" ? systemLocale() : choice;
};

const serverLocale = (locale: AppLocale) => (locale === "en-US" ? "en" : "zh");

function tellServer() {
  const host = hostConfig();
  if (host) void patchUserLocale(host, serverLocale(chosenLocale())).catch(() => {});
}

export async function loadLanguage() {
  const stored = await Storage.getItem(STORAGE_KEYS.LANGUAGE).catch(() => null);
  const known = LANGUAGE_CHOICES.find((choice) => choice === stored);
  if (known) languageChoice.set(known);
  setLocale(chosenLocale());
}

export function followLanguage() {
  effect(() => setLocale(chosenLocale()));
  effect(() => {
    const user = bootstrapData()?.user;
    if (user?.locale === null) untracked(tellServer);
  });
}

export function chooseLanguage(choice: LanguageChoice) {
  languageChoice.set(choice);
  void Storage.setItem(STORAGE_KEYS.LANGUAGE, choice).catch(() => {});
  tellServer();
}
