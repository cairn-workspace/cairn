import { expect, open, test } from "nsh/test";
import { open as openApp } from "./test/open-app";

const launch = (storage: Record<string, string> = {}) => open("./test/updated-notice-entry.tsx", { platform: "macos", storage });

test("the first launch of a new version says so until it is closed", async () => {
  const app = await launch({ "cairn.app-version": "0.1.9" });
  await app.waitFor("updated-notice");
  expect(app.shows("已更新到 0.2.0")).toBe(true);
  await app.press("updated-notice-close");
  await app.waitUntil(() => !app.shows("updated-notice"));
  expect(app.storage()["cairn.app-version"]).toBe("0.2.0");
});

test("the release page opens from the notice, which then goes away", async () => {
  const app = await launch({ "cairn.app-version": "0.1.9" });
  await app.waitFor("updated-notice");
  await app.press("updated-notice-open");
  expect(app.openedUrls()).toEqual(["https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview"]);
  expect(app.shows("updated-notice")).toBe(false);
});

test("a first install and a second launch say nothing about an update", async () => {
  const launches: Record<string, string>[] = [{}, { "cairn.app-version": "0.2.0" }];
  for (const storage of launches) {
    const app = await launch(storage);
    await app.waitUntil(() => app.storage()["cairn.app-version"] === "0.2.0");
    expect(app.shows("updated-notice")).toBe(false);
  }
});

test("checking for updates by hand always answers", async () => {
  const app = await openApp("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [], chiefThreads: [{ id: "coord-1", title: "Coordinator" }] },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("sidebar");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.waitFor("check-update-btn");
  await app.press("check-update-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("已是最新版本"));
});

for (const platform of ["macos", "windows"] as const) {
  test(`a published version is fetched and set to install at quit on its own (${platform})`, async () => {
    const calls = { downloads: 0, installs: 0 };
    const app = await open("./App.tsx", {
      platform,
      width: 1280,
      height: 820,
      clock: {},
      storage: { "cairn.onboarding.done.v1": "1", "cairn.host.v1": JSON.stringify({ url: "https://cairn.test", token: "k" }) },
      modules: {
        os: { homedir: () => "/nobody" },
        "nsh/updater": {
          checkForUpdate: async () => ({ version: "9.9.9", canInstall: true }),
          downloadUpdate: async () => {
            calls.downloads += 1;
          },
          installOnQuit: async () => {
            calls.installs += 1;
          },
        },
      },
      network: {
        "GET *api/bootstrap": {
          status: 200,
          body: { teamId: "t", user: { id: "u", name: "Alex" }, projects: [], todos: [], machines: [], chiefThreads: [], coordinatorChief: { threadId: "c" } },
        },
        "GET *api/conversations/*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      },
    });
    await app.wait(6000);
    expect(calls.downloads).toBe(1);
    expect(calls.installs).toBe(1);
  });
}
