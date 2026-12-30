import process from "process";
import { open as openEntry } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import {
  resolveActiveHandshake,
  signalTestDoneAndWaitRecorderStop,
  waitForRecorderStart,
} from "./capture-steps";

const HOST = {
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }),
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
};

export const openChinese: typeof openEntry = (entry, options) =>
  openEntry(entry, { localeSettings: { languages: ["zh-CN"] }, ...options });

export const open: typeof openEntry = async (entry, options) => {
  const app = await openChinese(entry, { ...options, storage: { ...HOST, ...options?.storage } });
  const active = await resolveActiveHandshake();
  if (!active) return app;

  await waitForRecorderStart({ entry: String(entry) });

  let stopped = false;
  const finishHandshake = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await signalTestDoneAndWaitRecorderStop();
    } catch {
      // Recorder may have already exited on timeout.
    }
  };

  if (
    typeof process !== "undefined" &&
    typeof (process as { once?: unknown }).once === "function"
  ) {
    (process as { once: (event: string, listener: () => void) => void }).once("beforeExit", () => {
      void finishHandshake();
    });
  }

  const maybeCloseable = app as unknown as { close?: () => Promise<void> | void };
  if (typeof maybeCloseable.close === "function") {
    const originalClose = maybeCloseable.close.bind(app);
    maybeCloseable.close = async () => {
      await finishHandshake();
      await originalClose();
    };
  }
  return app;
};
