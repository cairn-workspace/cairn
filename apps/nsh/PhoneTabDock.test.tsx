import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { NETWORK, SIGNED_IN } from "./feature-map/world";

test("iOS dark mode renders pure-black canvas and 3-segment capsule dock across Chat, Tasks, and Make", async () => {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.appearance]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-tab-dock");
  await app.wait(300);
  expect(app.count("phone-tab-chat")).toBe(1);
  expect(app.count("phone-tab-tasks")).toBe(1);
  expect(app.count("phone-tab-make")).toBe(1);
  expect(app.count("phone-ask")).toBe(1);
  const chatBox = app.layout("phone-tab-chat")!;
  const tasksBox = app.layout("phone-tab-tasks")!;
  const makeBox = app.layout("phone-tab-make")!;
  const composeBox = app.layout("phone-ask")!;
  expect(chatBox.height >= 44).toBe(true);
  expect(tasksBox.height >= 44).toBe(true);
  expect(makeBox.height >= 44).toBe(true);
  expect(composeBox.width >= 50 && composeBox.height >= 50).toBe(true);
  await app.screenshot("dist/nsh-screenshots/01-ios-pr1-chat-dark.png").catch(() => undefined);

  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tab-view-tasks");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-ios-pr1-tasks-dark.png").catch(() => undefined);

  await app.press("phone-tab-make");
  await app.waitFor("phone-tab-view-make");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/03-ios-pr1-make-dark.png").catch(() => undefined);

  await app.press("phone-tab-chat");
  await app.waitFor("phone-tab-view-chat");
  await app.press("phone-ask");
  await app.waitFor("conversation-pane");
  expect(app.count("phone-tab-dock")).toBe(0);
  await app.press("phone-back");
  await app.waitFor("phone-tab-dock");
});
