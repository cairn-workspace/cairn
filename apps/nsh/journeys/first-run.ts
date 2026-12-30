import { expect, test } from "nsh/test";
import { openChinese as open } from "../test/open-app";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

export interface JourneyRun {
  server: string;
  pictures: string | null;
  scheme: "light" | "dark";
}

const MESSAGE = "帮我看看登录页，按钮点不动";
const PROJECT = "登录页改版";

export function firstRunJourney(run: JourneyRun) {
  const line = (move: "down" | "up") => console.log(`first-run line ${move}`);

  test("a new user's first ten minutes on an empty server", async () => {
    let taken = 0;
    const start = (storage: Record<string, string>) =>
      open("./App.tsx", {
        platform: "macos",
        width: 1180,
        height: 780,
        colorScheme: run.scheme,
        network: "live",
        ...(run.pictures ? {} : { modules: { os: { homedir: () => "" } } }),
        storage,
      });
    let app = await start({ [STORAGE_KEYS.HOST]: JSON.stringify({ url: run.server, token: "verify-cairn-scratch", name: "verify-cairn" }) });
    const seen = async (name: string, window: "main" | "settings" = "main") => {
      console.log(`first-run ${++taken} ${name}`);
      if (!run.pictures) return;
      await app.wait(700);
      await app.window(window).screenshot(`${run.pictures}/${String(taken).padStart(2, "0")}-${name}-${run.scheme}.png`);
    };

    await app.waitFor("onboarding-overlay", { timeout: 15_000 });
    await seen("guide");
    for (let page = 0; page < 6 && app.shows("onboarding-overlay"); page++) await app.press("onboard-next-btn");
    await app.waitFor("start-page", { timeout: 15_000 });
    await seen("start");

    await app.type("composer-input", MESSAGE);
    await app.press("composer-send-btn");
    await app.waitFor("provider-sheet", { timeout: 15_000 });
    expect(app.shows("onboarding-overlay")).toBe(false);
    expect(app.shows("toast-banner")).toBe(false);
    await seen("message-needs-a-model");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("provider-sheet"));
    expect(app.value("composer-input")).toBe(MESSAGE);

    await app.press("new-project-btn");
    await app.waitFor("create-project-sheet");
    await app.type("project-name", PROJECT);
    await app.press("create-project-sheet-confirm");
    await app.waitFor(`text:准备处理${PROJECT}`, { timeout: 15_000 });
    await seen("new-project-is-open");

    await app.keyboard.press("mod+,");
    await app.waitFor("settings-window");
    await app.waitFor("reopen-onboarding-btn");
    await seen("settings", "settings");
    await app.window("settings").pressClose();

    const greeting = `text:准备处理${PROJECT}`;
    const middle = app.layout("composer-bar")!.y;
    const stayedPut = () => {
      expect(app.shows(greeting)).toBe(true);
      expect(Math.abs(app.layout("composer-bar")!.y - middle)).toBeLessThan(12);
    };
    await app.type("composer-input", MESSAGE);
    await app.waitUntil(() => Object.values(app.storage()).filter((value) => value.includes(MESSAGE)).length > 0);

    line("down");
    if (run.pictures) {
      await app.waitFor("connection-notice", { timeout: 15_000 });
      stayedPut();
      await seen("connection-lost");
    }
    app = await start(app.storage());
    await app.waitFor("connection-notice", { timeout: 15_000 });
    await app.waitFor(greeting);
    stayedPut();
    await app.waitUntil(() => app.value("composer-input") === MESSAGE);
    await seen("reopened-without-the-server");
    await app.press("composer-send-btn");
    await app.waitFor("text:立即发送", { timeout: 15_000 });
    expect(app.texts().some((text) => text.includes(MESSAGE))).toBe(true);
    expect(app.texts().filter((text) => text.includes("连不上"))).toHaveLength(1);
    await seen("message-could-not-leave");

    line("up");
    await app.waitUntil(() => !app.shows("connection-notice") && !app.texts().includes("立即发送"), { timeout: 20_000 });
    await seen("connected-again");
  }, 110_000);
}
