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

test("iOS dark-mode Chat renders collapsed pill PhoneComposer, icon-only model trigger, and non-overlapping AI disclaimer", async () => {
  const app = await openDarkPhoneChat();

  await app.waitFor("phone-title-dot");
  await app.waitFor("phone-top-actions-capsule");
  await app.waitFor("phone-quick-search");
  await app.waitFor("phone-panels");
  await app.waitFor("phone-ai-disclaimer");
  await app.waitFor("model-picker-trigger");

  const back = app.layout("phone-back")!;
  const title = app.layout("thread-title-trigger")!;
  const search = app.layout("phone-quick-search")!;
  const panels = app.layout("phone-panels")!;
  const composer = app.layout("composer-bar")!;
  const modelTrigger = app.layout("model-picker-trigger")!;
  const disclaimer = app.layout("phone-ai-disclaimer")!;
  const pane = app.layout("conversation-pane")!;

  expect(back.width).toBeGreaterThanOrEqual(44);
  expect(back.height).toBeGreaterThanOrEqual(44);
  expect(title.height).toBeGreaterThanOrEqual(44);
  expect(search.width).toBeGreaterThanOrEqual(44);
  expect(search.height).toBeGreaterThanOrEqual(44);
  expect(panels.width).toBeGreaterThanOrEqual(44);
  expect(panels.height).toBeGreaterThanOrEqual(44);
  expect(composer.height).toBeGreaterThanOrEqual(44);
  expect(composer.height).toBeLessThanOrEqual(56);
  expect(modelTrigger.width).toBeLessThanOrEqual(44);
  expect(disclaimer.y).toBeGreaterThanOrEqual(composer.y + composer.height - 1);
  expect(panels.x + panels.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  expect(composer.x + composer.width).toBeLessThanOrEqual(pane.x + pane.width + 1);

  await app.screenshot(`${SHOT_DIR}/01-chat-dark-collapsed-pill-composer.png`).catch(() => undefined);
});

test("iOS dark-mode PhoneComposer expands into multi-line rectangle with full controls and zero disclaimer overlap", async () => {
  const app = await openDarkPhoneChat();

  await app.waitFor("phone-ai-disclaimer");
  await app.waitFor("model-picker-trigger");
  const collapsed = app.layout("composer-bar")!;
  const collapsedModel = app.layout("model-picker-trigger")!;

  await app.type(
    "composer-input",
    "Please review the deployment pipeline and check why the iOS Simulator build failed",
  );
  await app.waitFor("composer-bar");

  const expanded = app.layout("composer-bar")!;
  const expandedModel = app.layout("model-picker-trigger")!;
  const disclaimer = app.layout("phone-ai-disclaimer")!;

  expect(expanded.height).toBeGreaterThan(collapsed.height + 14);
  expect(expandedModel.width).toBeGreaterThan(collapsedModel.width + 20);
  expect(disclaimer.y).toBeGreaterThanOrEqual(expanded.y + expanded.height - 1);

  await app.screenshot(`${SHOT_DIR}/02-chat-dark-expanded-rect-composer.png`).catch(() => undefined);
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

  await app.screenshot(`${SHOT_DIR}/03-chat-dark-slash-command.png`).catch(() => undefined);
});
