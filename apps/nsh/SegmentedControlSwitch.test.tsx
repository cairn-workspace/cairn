import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function snap(app: Awaited<ReturnType<typeof open>>, path: string) {
  try {
    await app.screenshot(path);
  } catch (err) {
    if (!String(err).includes("needs a real platform")) throw err;
  }
}

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
  todos: [],
  machines: [{ id: "mini", name: "Studio Mac mini", kind: "local", online: true, capabilities: {} }],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
  skills: [],
};

const USAGE_DAILY = {
  days: [
    {
      date: "2026-12-28",
      inputTokens: 120000,
      outputTokens: 28000,
      cacheReadTokens: 45000,
      cacheWriteTokens: 10000,
      costUsd: 1.42,
      models: { "claude-sonnet-4": { inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      projects: { p1: { name: "cairn", inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      providers: { anthropic: { inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      tools: { shell: { calls: 14, tokens: 32000 } },
      machines: { mini: { name: "Studio Mac mini", inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      kinds: { worker: { inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
    },
  ],
  conversations: [],
};

test("SegmentedControl switches rapidly on Usage breakdown without stale hover ghosting", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        url: "https://mac-mini.tail-demo.example.com",
        token: "cairn_dev_demo",
        name: "Studio",
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [], records: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/usage*": { status: 200, body: USAGE_DAILY },
      "GET *api/teams/team-demo/providers": { status: 200, body: [] },
      "GET *api/teams/team-demo/model-routes": { status: 200, body: {} },
      "GET *api/teams/team-demo/models*": { status: 200, body: { models: [] } },
      "GET *accounts*": { status: 200, body: { accounts: {} } },
    },
  });

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-usage");
  await app.press("settings-nav-usage");
  await app.waitFor("usage-breakdown");
  await pause(400);
  await snap(app, "dist/nsh-screenshots/01-usage-segmented-initial.png");

  await app.press("usage-breakdown-projects");
  await pause(40);
  await app.press("usage-breakdown-providers");
  await pause(40);
  await app.press("usage-breakdown-tools");
  await pause(40);
  await app.press("usage-breakdown-machines");
  await pause(400);
  expect(app.shows("usage-breakdown-machines")).toBe(true);
  await snap(app, "dist/nsh-screenshots/02-usage-segmented-after-rapid-switch.png");
});
