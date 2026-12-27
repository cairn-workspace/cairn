import { open as openEntry } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const HOST = {
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }),
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
};

export const openChinese: typeof openEntry = (entry, options) =>
  openEntry(entry, { localeSettings: { languages: ["zh-CN"] }, ...options });

export const open: typeof openEntry = (entry, options) =>
  openChinese(entry, { ...options, storage: { ...HOST, ...options?.storage } });
