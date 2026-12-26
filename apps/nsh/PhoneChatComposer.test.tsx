import { type App, expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

async function openDarkPhoneChat(): Promise<App> {
  const app = await open("./App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("worker-row-t-merge");
  await app.press("nav-coordinator");
  await app.waitFor("conversation-pane");
  await app.waitFor("composer-bar");
  return app;
}

test("iOS dark-mode Chat renders capsule top bar, AI disclaimer, and >=44pt touch targets", async () => {
  const app = await openDarkPhoneChat();

  await app.waitFor("phone-title-dot");
  await app.waitFor("phone-top-actions-capsule");
  await app.waitFor("phone-quick-search");
  await app.waitFor("phone-panels");
  await app.waitFor("phone-ai-disclaimer");

  const back = app.layout("phone-back")!;
  const title = app.layout("thread-title-trigger")!;
  const search = app.layout("phone-quick-search")!;
  const panels = app.layout("phone-panels")!;
  const composer = app.layout("composer-bar")!;
  const pane = app.layout("conversation-pane")!;

  expect(back.width).toBeGreaterThanOrEqual(44);
  expect(back.height).toBeGreaterThanOrEqual(44);
  expect(title.height).toBeGreaterThanOrEqual(44);
  expect(search.width).toBeGreaterThanOrEqual(44);
  expect(search.height).toBeGreaterThanOrEqual(44);
  expect(panels.width).toBeGreaterThanOrEqual(44);
  expect(panels.height).toBeGreaterThanOrEqual(44);
  expect(composer.height).toBeGreaterThanOrEqual(44);
  expect(panels.x + panels.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  expect(composer.x + composer.width).toBeLessThanOrEqual(pane.x + pane.width + 1);

  await app.screenshot(`${SHOT_DIR}/01-chat-dark-capsule-composer.png`).catch(() => undefined);
});

test("iOS dark-mode Chat '/' prefix opens slash-command & plugins suggestion panel with >=44pt rows", async () => {
  const app = await openDarkPhoneChat();

  await app.type("composer-input", "/");
  await app.waitFor("composer-suggestions");
  await app.waitFor("suggest-command-plugins");

  const panel = app.layout("composer-suggestions")!;
  const pluginRow = app.layout("suggest-command-plugins")!;
  const composer = app.layout("composer-bar")!;

  expect(pluginRow.height).toBeGreaterThanOrEqual(44);
  expect(panel.y + panel.height).toBeLessThanOrEqual(composer.y + 4);

  await app.screenshot(`${SHOT_DIR}/02-chat-dark-slash-command.png`).catch(() => undefined);
});
