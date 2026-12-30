import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("iOS V2 native Liquid Glass dock, L1 Coordinator Chat tab, Tasks absorbs Home, and bottom-right Executor button", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-tab-dock");
  await app.waitFor("conversation-pane");
  await app.waitFor("composer-bar");
  await app.wait(300);

  expect(app.count("phone-tab-chat")).toBe(1);
  expect(app.count("phone-tab-tasks")).toBe(1);
  expect(app.count("phone-tab-tabs")).toBe(1);
  expect(app.count("phone-sessions")).toBe(1);
  expect(app.count("phone-ask")).toBe(0);
  expect(app.count("nav-coordinator")).toBe(0);
  expect(app.count("nav-make")).toBe(0);
  expect(app.count("phone-drawer-btn")).toBe(1);
  expect(app.count("phone-back")).toBe(0);

  const dockBox = app.layout("phone-tab-dock")!;
  const chatBox = app.layout("phone-tab-chat")!;
  const tasksBox = app.layout("phone-tab-tasks")!;
  const makeBox = app.layout("phone-tab-tabs")!;
  const sessionsBox = app.layout("phone-sessions")!;
  const composerBox = app.layout("composer-bar")!;
  expect(chatBox.height).toBeGreaterThanOrEqual(44);
  expect(tasksBox.height).toBeGreaterThanOrEqual(44);
  expect(makeBox.height).toBeGreaterThanOrEqual(44);
  expect(sessionsBox.width).toBeGreaterThanOrEqual(50);
  expect(sessionsBox.height).toBeGreaterThanOrEqual(50);
  expect(app.count("phone-sessions-machine-mark")).toBe(1);
  expect(Math.abs(sessionsBox.height - dockBox.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(composerBox.x - dockBox.x)).toBeLessThanOrEqual(2);
  expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(dockBox.y - 6);
  await app.screenshot(`${SHOT_DIR}/01-ios-v2-l1-chat-dark.png`).catch(() => undefined);

  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tab-view-tasks");
  await app.waitFor("worker-row-t-merge");
  expect(app.count("nav-coordinator")).toBe(0);
  expect(app.count("open-settings-btn")).toBe(0);
  expect(app.count("phone-drawer-btn")).toBe(1);
  await app.wait(250);
  await app.screenshot(`${SHOT_DIR}/02-ios-v2-tasks-dark.png`).catch(() => undefined);

  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.wait(250);
  await app.screenshot(`${SHOT_DIR}/03-ios-v2-sessions-dark.png`).catch(() => undefined);
  await app.press("phone-sessions-close");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tab-view-tabs");
  await app.wait(250);
  await app.screenshot(`${SHOT_DIR}/04-ios-v2-make-dark.png`).catch(() => undefined);

  await app.press("phone-tab-chat");
  await app.waitFor("phone-tab-view-chat");
  await app.waitFor("conversation-pane");
  expect(app.count("phone-tab-dock")).toBe(1);
});
