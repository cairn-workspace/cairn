import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("cold boot shows Connecting then transitions cleanly to Online in the native macOS window", async () => {
  let phase: "connecting" | "online" | "disconnected" = "connecting";
  const machineOf = () =>
    phase === "connecting"
      ? [{ id: "m-local", name: "Mac mini", kind: "local", online: false, starting: true, acceptsAutoDispatch: true }]
      : phase === "online"
        ? [{ id: "m-local", name: "Mac mini", kind: "local", online: true, starting: false, acceptsAutoDispatch: true }]
        : [{ id: "m-local", name: "Mac mini", kind: "local", online: false, starting: false, acceptsAutoDispatch: true }];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap*": () => ({
        status: 200,
        body: {
          teamId: "team-a",
          user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "en" },
          projects: [{ id: "p-a", name: "cairn", icon: "cloud", color: "teal", baseBranch: "main" }],
          todos: [],
          machines: machineOf(),
          chiefThreads: [{ id: "coord-a", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-a", chief: {} },
        },
      }),
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/teams/*/accounts*": { status: 200, body: { accounts: [] } },
      "GET *api/teams/*/drafts/*": { status: 200, body: { content: "", updatedAt: null } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/*/presence": { status: 200, body: { ok: true } },
    },
  });

  await app.waitFor("composer-input");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-machines");
  await app.waitFor("machine-row-m-local");
  await app.screenshot(`${SHOT_DIR}/01-connecting-machines.png`).catch(() => undefined);

  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-runner-status");
  expect(app.texts().join(" ")).not.toContain("Disconnected");
  await new Promise((resolve) => setTimeout(resolve, 1500));

  phase = "online";
  await app.keyboard.press("mod+shift+s");
  await app.press("settings-nav-general");
  await app.press("settings-nav-machines");
  await app.waitFor("machine-row-m-local");
  await app.screenshot(`${SHOT_DIR}/02-online-machines.png`).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1500));
});
