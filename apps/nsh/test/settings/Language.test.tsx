import { expect, test } from "nsh/test";
import { ADVANCED_NAV_ITEMS, PRIMARY_NAV_ITEMS } from "../../src/lib/settings-nav";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const BOOT = {
  teamId: "t",
  user: { id: "u1", name: "Alex", locale: "zh" },
  projects: [], todos: [], machines: [], chiefThreads: [{ id: "c1", title: "Coordinator" }],
  coordinatorChief: { threadId: "c1", chief: {} },
};

type Options = NonNullable<Parameters<typeof open>[1]>;

async function openApp(more: Options = {}, locale: string | null = "zh") {
  const sent: unknown[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1200, height: 900, ...more,
    network: {
      "GET *api/bootstrap": { status: 200, body: { ...BOOT, user: { ...BOOT.user, locale } } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *memories*": { status: 200, body: { memories: [] } },
      "GET *artifacts*": { status: 200, body: { artifacts: [] } },
      "PATCH *api/user/me": (request) => { sent.push(JSON.parse(String(request.body))); return { status: 200, body: {} }; },
    },
  });
  await app.waitFor("open-settings-btn");
  return { app, sent };
}

async function openGeneral(app: Awaited<ReturnType<typeof open>>) {
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("language-select");
}

test("picking English turns the open window, the menu bar and the server's words to English at once", async () => {
  const { app, sent } = await openApp();
  await openGeneral(app);
  expect(app.shows("跟随系统") || app.shows("Follow system")).toBe(true);
  await app.press("language-select");
  await app.chooseMenuItem("English");
  await app.waitFor("Appearance");
  expect(app.shows("外观")).toBe(false);
  expect(sent).toEqual([{ locale: "en" }]);
  await app.press("language-select");
  await app.chooseMenuItem("简体中文");
  await app.waitFor("外观");
  expect(sent).toEqual([{ locale: "en" }, { locale: "zh" }]);
});

test("the saved choice is there from the first picture", async () => {
  const { app } = await openApp({ storage: { [STORAGE_KEYS.LANGUAGE]: "en-US" } });
  await openGeneral(app);
  expect(app.shows("English")).toBe(true);
  expect(app.shows("外观")).toBe(false);
});

test("without a choice the app speaks the system's language", async () => {
  const { app } = await openApp({ localeSettings: { languages: ["fr-FR", "en-GB"] } });
  await openGeneral(app);
  expect(app.shows("Follow system")).toBe(true);
});

test("an account without a language takes the one on screen, and one that has it is left alone", async () => {
  const fresh = await openApp({ localeSettings: { languages: ["en-US"] } }, null);
  await fresh.app.waitUntil(() => fresh.sent.length > 0);
  expect(fresh.sent).toEqual([{ locale: "en" }]);
  const known = await openApp({ localeSettings: { languages: ["en-US"] } });
  await openGeneral(known.app);
  expect(known.sent).toEqual([]);
});

const CHINESE = /[\u4e00-\u9fff]/;

test("after a switch no Chinese stays on any page of Settings or on the side panel's open tabs", async () => {
  const { app } = await openApp({ width: 1400, storage: { [STORAGE_KEYS.LANGUAGE]: "zh-CN" } });
  for (const tab of ["t", "o", "c", "m"]) await app.keyboard.press(`alt+shift+mod+${tab}`);
  await app.waitFor("记忆");
  await openGeneral(app);
  await app.press("language-select");
  await app.chooseMenuItem("English");
  await app.waitFor("Appearance");
  const left: string[] = [];
  for (const { id } of [...PRIMARY_NAV_ITEMS, ...ADVANCED_NAV_ITEMS]) {
    if (ADVANCED_NAV_ITEMS.some((item) => item.id === id)) {
      await app.press("settings-nav-advanced");
      await app.press(`settings-nav-${id}`);
    } else await app.press(`settings-nav-${id}`);
    await app.wait(150);
    left.push(...app.texts().filter((text) => CHINESE.test(text)).map((text) => `${id}: ${text}`));
  }
  expect([...new Set(left)]).toEqual([]);
});
