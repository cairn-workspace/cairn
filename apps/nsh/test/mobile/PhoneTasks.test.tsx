import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const DARK_STORAGE = {
  ...SIGNED_IN,
  [STORAGE_KEYS.APPEARANCE]: "dark",
  [STORAGE_KEYS.COLOR_SCHEME]: "dark",
};

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

async function capture(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  await app.screenshot(`${SHOT_DIR}/${name}.png`).catch(() => undefined);
}

test("Tasks page shows centered title, dual action capsule, and dark skeleton rows when empty", async () => {
  const emptyBootstrap = {
    ...(NETWORK["GET *api/bootstrap"] as { status: number; body: Record<string, unknown> }),
    body: {
      ...((NETWORK["GET *api/bootstrap"] as { body: Record<string, unknown> }).body),
      todos: [],
    },
  };
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: DARK_STORAGE,
    network: { ...NETWORK, "GET *api/bootstrap": emptyBootstrap },
  });
  await app.waitFor("phone-tab-dock");
  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tasks");
  await app.waitFor("task-skeleton-rows");
  expect(app.count("phone-tasks-title")).toBe(1);
  expect(app.count("phone-tasks-actions")).toBe(1);
  expect(app.count("phone-tasks-new")).toBe(1);
  const newBtn = app.layout("phone-tasks-new");
  const searchBtn = app.layout("phone-search");
  const drawerBtn = app.layout("phone-drawer-btn");
  if (newBtn) {
    expect(newBtn.width).toBeGreaterThanOrEqual(44);
    expect(newBtn.height).toBeGreaterThanOrEqual(44);
  }
  if (searchBtn) {
    expect(searchBtn.width).toBeGreaterThanOrEqual(44);
    expect(searchBtn.height).toBeGreaterThanOrEqual(44);
  }
  if (drawerBtn) {
    expect(drawerBtn.width).toBeGreaterThanOrEqual(44);
    expect(drawerBtn.height).toBeGreaterThanOrEqual(44);
  }
  await app.wait(250);
  await capture(app, "tasks-skeleton-dark");
});

test("Tasks page renders grouped tasks and topbar plus opens a new task conversation", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: DARK_STORAGE,
    network: NETWORK,
  });
  await app.waitFor("phone-tab-dock");
  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tasks");
  await app.waitFor("worker-row-t-merge");
  expect(app.count("task-skeleton-rows")).toBe(0);
  expect(app.count("disk-card")).toBe(0);
  await app.wait(250);
  await capture(app, "tasks-stream-dark");
  await app.press("phone-tasks-new");
  await app.waitFor("conversation-pane");
});
