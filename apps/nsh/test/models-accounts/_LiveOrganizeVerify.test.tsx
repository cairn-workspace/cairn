import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

interface LiveClientConfig {
  url: string;
  token: string;
  teamId: string;
  manualModelId: string;
  manualNote: string;
  autoModelId: string;
  autoNote: string;
}

test("live Mac mini end-to-end organize and toast undo without stubs", async () => {
  const raw = await readFile(`${homedir()}/.cache/cairn-live-verify-client.json`, "utf8");
  const cfg = JSON.parse(raw) as LiveClientConfig;

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    network: "live",
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({
        url: cfg.url,
        token: cfg.token,
        name: "Mac mini Live",
      }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
  });

  await app.waitUntil(
    () =>
      app.texts().some((t) => t.trim().length > 0) &&
      !app.texts().some((t) => t.includes("正在连接")),
    { timeout: 25_000 },
  );
  await app.wait(600);
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models", { timeout: 15_000 });
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card", { timeout: 15_000 });
  await app.waitFor("source-favorites", { timeout: 15_000 });
  await app.press("source-favorites");
  await app.waitFor(`favorite-model-row-${cfg.manualModelId}`, { timeout: 15_000 });
  await app.waitFor("favorite-models-organize", { timeout: 15_000 });
  await app.wait(300);

  await captureStep(app.window("settings"), "01-live-before-organize", {
    label: "真实 Mac mini 订阅已接入 · 初始 2 条常用模型（含手写备注）",
    holdMs: 800,
  });

  expect(app.texts().join("\n")).toContain(cfg.manualNote);

  await app.press("favorite-models-organize");
  await app.wait(350);
  await captureStep(app.window("settings"), "02-live-organizing", {
    label: "点击「智能整理」· 正在真实调用本机订阅模型",
    holdMs: 300,
  });

  try {
    await app.waitUntil(() => app.shows("favorite-models-organize-undo"), { timeout: 85_000 });
  } catch (err) {
    await captureStep(app.window("settings"), "02b-live-organize-failed", {
      label: "真实调用未出现撤回 Toast（排错现场）",
      holdMs: 500,
    });
    const dump = app.texts().join(" | ");
    throw new Error(`Organize toast did not appear within 85s. Texts: ${dump.slice(0, 1200)}`, {
      cause: err,
    });
  }

  await captureStep(app.window("settings"), "03-live-after-organize-toast", {
    label: "真实 LLM 返回 · 白话备注已生成且顶部出现绿色 Toast「撤回」",
    holdMs: 250,
  });

  await app.press("favorite-models-organize-undo");
  await app.waitUntil(
    () =>
      app.shows(`favorite-model-row-${cfg.manualModelId}`) &&
      app.shows(`favorite-model-row-${cfg.autoModelId}`) &&
      app.texts().join("\n").includes(cfg.manualNote),
    { timeout: 15_000 },
  );
  await app.wait(300);
  await captureStep(app.window("settings"), "04-live-after-undo", {
    label: "点击 Toast「撤回」· 真实 PUT 写回原 2 条模型与手写备注",
    holdMs: 800,
  });
});
