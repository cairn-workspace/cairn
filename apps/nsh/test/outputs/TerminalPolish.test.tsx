async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

import { expect, test } from "nsh/test";
import {
  defaultAppOpenCommand,
  localHostConfigPath,
  quickLookCommand,
} from "../../src/lib/platform-guards";
import { isMacDesktop } from "../../src/lib/platform/index";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import {
  createTerminalDa1Fallback,
  DEFAULT_DA1_REPLY,
  resolveLocalShellLaunch,
  TERMINAL_SCROLLBACK,
  terminalFontFamily,
  terminalPalette,
} from "../../src/lib/terminal-config";
import { open } from "../open-app";

test("terminalPalette provides 16-color light and dark palettes aligned with tokens.json", () => {
  const light = terminalPalette("light");
  const dark = terminalPalette("dark");

  expect(light.background).toBe("#ffffff");
  expect(light.foreground).toBe("#161618");
  expect(light.ansi).toHaveLength(16);
  expect(light.ansi?.[3]).not.toBe("#ffff00");

  expect(dark.background).toBe("#111113");
  expect(dark.foreground).toBe("#f0f0f3");
  expect(dark.ansi).toHaveLength(16);
  expect(TERMINAL_SCROLLBACK).toBeGreaterThanOrEqual(5000);
});

test("terminalFontFamily includes Nerd Font and CJK fallback per platform", () => {
  const mac = terminalFontFamily("macos");
  const win = terminalFontFamily("windows");
  const linux = terminalFontFamily("linux");

  expect(mac).toContain("Nerd Font");
  expect(mac).toContain("PingFang SC");
  expect(win).toContain("Nerd Font");
  expect(win).toContain("Microsoft YaHei UI");
  expect(linux).toContain("Nerd Font");
  expect(linux).toContain("Noto Sans Mono CJK SC");
});

test("resolveLocalShellLaunch preserves user fish shell without zsh-only flags and guards non-macOS", () => {
  const fish = resolveLocalShellLaunch({
    os: "macos",
    envShell: "/opt/homebrew/bin/fish",
    cols: 120,
    rows: 36,
  });
  expect(fish?.command).toBe("/usr/bin/script");
  expect(fish?.args.join(" ")).toContain("'/opt/homebrew/bin/fish' -i");
  expect(fish?.args.join(" ")).not.toContain("no_prompt_sp");

  const zsh = resolveLocalShellLaunch({
    os: "macos",
    envShell: "/bin/zsh",
    cols: 100,
    rows: 30,
  });
  expect(zsh?.args.join(" ")).toContain("'/bin/zsh' -o no_prompt_sp -i");

  expect(resolveLocalShellLaunch({ os: "windows", envShell: "/bin/zsh", cols: 80, rows: 24 })).toBeNull();
  expect(resolveLocalShellLaunch({ os: "ios", envShell: "/bin/zsh", cols: 80, rows: 24 })).toBeNull();
});

test("platform guards isolate macOS-only paths and commands from non-macOS hosts", () => {
  expect(isMacDesktop("macos")).toBe(true);
  expect(isMacDesktop("windows")).toBe(false);
  expect(isMacDesktop("ios")).toBe(false);

  expect(localHostConfigPath("/Users/alex", "macos")).toBe(
    "/Users/alex/Library/Application Support/com.xiechimon.cairn/cairn-host.json",
  );
  expect(localHostConfigPath("/home/alex", "linux", { XDG_CONFIG_HOME: "/home/alex/.cfg" })).toBe(
    "/home/alex/.cfg/com.xiechimon.cairn/cairn-host.json",
  );
  expect(localHostConfigPath("C:/Users/alex", "windows", { APPDATA: "C:/Users/alex/AppData/Roaming" })).toBe(
    "C:/Users/alex/AppData/Roaming/com.xiechimon.cairn/cairn-host.json",
  );

  expect(quickLookCommand("/tmp/doc.pdf", "macos")?.command).toBe("/usr/bin/qlmanage");
  expect(quickLookCommand("/tmp/doc.pdf", "linux")?.command).toBe("xdg-open");
  expect(defaultAppOpenCommand("/tmp/doc.pdf", "ios")).toBeNull();
});

test("createTerminalDa1Fallback answers unanswered DA1 queries and yields to native terminal replies", async () => {
  const replies: string[] = [];
  const fallback = createTerminalDa1Fallback((reply) => replies.push(reply), 15);

  fallback.onOutput("hello ");
  fallback.onOutput("\x1b[");
  fallback.onOutput("0c");
  await new Promise((r) => setTimeout(r, 40));
  expect(replies).toEqual([DEFAULT_DA1_REPLY]);

  fallback.onOutput("\x1b[c");
  fallback.onInput("\x1b[?1;2c");
  await new Promise((r) => setTimeout(r, 40));
  expect(replies).toEqual([DEFAULT_DA1_REPLY]);

  fallback.onOutput("\x1b[c");
  fallback.dispose();
  await new Promise((r) => setTimeout(r, 40));
  expect(replies).toEqual([DEFAULT_DA1_REPLY]);
});

test("right-panel terminal renders with light palette and user-shell launch", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("right-toggle-btn");
  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-option-terminal");
  await app.press("new-tab-option-terminal");
  await app.waitFor("terminal-pane");
  await app.wait(300);
  await maybeShoot(app, "terminal-polish-light");
});
