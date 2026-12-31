import { expect, test, type StubResponse } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DARK_STORAGE = {
  ...SIGNED_IN,
  [STORAGE_KEYS.APPEARANCE]: "dark",
};

test("dark mode renders coordinator main, settings sections, and sheets cleanly", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    storage: DARK_STORAGE,
    network: NETWORK,
  });

  await app.waitFor("open-settings-btn");
  await pause(400);
  await app.screenshot("dist/nsh-screenshots/01-dark-coordinator-main.png").catch(() => undefined);

  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
  await pause(250);
  await app.screenshot("dist/nsh-screenshots/08-dark-feedback-sheet.png").catch(() => undefined);
  await app.keyboard.press("Escape");
  await pause(200);

  await app.press("open-settings-btn");
  await app.waitFor("account-menu-settings");
  await app.press("account-menu-settings");
  await app.waitFor("settings-nav-models");
  const settings = app.window("settings");

  await app.press("settings-nav-models");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/02-dark-settings-models.png").catch(() => undefined);

  if (app.shows("provider-add")) {
    await app.press("provider-add");
    await pause(300);
    await settings.screenshot("dist/nsh-screenshots/02b-dark-add-provider-sheet.png").catch(() => undefined);
    await app.keyboard.press("Escape");
    await pause(200);
  }

  await app.press("settings-nav-machines");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/03-dark-settings-machines.png").catch(() => undefined);

  await app.press("settings-nav-usage");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/04-dark-settings-usage.png").catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-automations");
  await app.press("settings-nav-automations");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/05-dark-settings-automations.png").catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-secrets");
  await app.press("settings-nav-secrets");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/06-dark-settings-secrets.png").catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-voice");
  await app.press("settings-nav-voice");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/07-dark-settings-voice.png").catch(() => undefined);

  expect(app.shows("settings-nav-models")).toBe(true);
});

test("dark mode renders onboarding flow cleanly", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1120,
    height: 760,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "dark",
    },
    network: NETWORK,
  });

  await pause(500);
  await app.screenshot("dist/nsh-screenshots/09-dark-onboarding.png").catch(() => undefined);
  expect(app.windowIds().length).toBeGreaterThan(0);
});

test("dark mode renders right panel output preview, task thread, and ask-user card cleanly", async () => {
  const htmlDoc =
    '<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:24px;margin:0;background:#18181b;color:#f4f4f5"><h1>Dark Preview</h1><p>Semantic surface check</p></body></html>';
  const network: Record<string, StubResponse> = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        authenticated: true,
        user: { id: "u1", name: "Tester" },
        projects: [{ id: "p1", name: "Cairn", path: "/tmp/cairn" }],
        activeProjectId: "p1",
        chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        coordinatorChief: {
          threadId: "coord-1",
          chief: { context: { tokens: 1200, contextWindow: 200000, compactAt: 160000 } },
        },
        todos: [
          {
            id: "t1",
            title: "Audit dark mode tokens",
            projectId: "p1",
            section: "working",
            phase: "building",
            seqNum: 1,
            oarSessionId: "oar-t1",
            execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
          },
          {
            id: "t2",
            title: "Archived verification run",
            projectId: "p1",
            section: "done",
            phase: "completed",
            archived: true,
            seqNum: 2,
            oarSessionId: "oar-t2",
            execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
          },
        ],
        machines: [
          {
            id: "m1",
            name: "Mac Studio",
            os: "macos",
            online: true,
            capabilities: { browser: false, terminal: true, desktop: true },
          },
        ],
      },
    },
    "GET *api/conversations/*": {
      status: 200,
      body: {
        messages: [
          { id: "m1", role: "user", content: "Inspect dark preview and confirm token parity.", createdAt: 1_790_000_001_000 },
          { id: "m2", role: "assistant", content: "Dark preview is open in the right panel.", createdAt: 1_790_000_002_000 },
        ],
        questions: [
          {
            id: "q-dark-1",
            status: "pending",
            questions: [
              {
                header: "Theme",
                question: "Confirm dark surface contrast?",
                options: [
                  { label: "Approve", description: "Looks sharp in Dark Mode" },
                  { label: "Adjust", description: "Needs higher contrast" },
                ],
              },
            ],
          },
        ],
      },
    },
    "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
    "GET *api/threads/*/design": {
      status: 200,
      body: {
        pages: [{ fileName: "dark-audit.html", kind: "page", current: { id: "v1", attachmentId: "a1", seq: 1 } }],
      },
    },
    "GET *api/todos/*/design": { status: 200, body: { pages: [] } },
    "GET *api/attachments/a1": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: htmlDoc },
    "GET *api/computers": { status: 200, body: [] },
    "GET *api/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    storage: DARK_STORAGE,
    network,
  });

  await app.waitFor("open-settings-btn");
  await pause(500);
  await app.screenshot("dist/nsh-screenshots/10-dark-right-panel-and-ask-user.png").catch(() => undefined);
  expect(app.windowIds().length).toBeGreaterThan(0);
});
