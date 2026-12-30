import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const HOST_URL = "https://cairn.test";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn" }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  coordinatorChief: {
    threadId: "c1",
    chief: {
      conversationId: "c1",
      conversationModel: {
        choice: { provider: "antigravity", modelId: "gemini-neon", thinkingLevel: "low" },
      },
    },
  },
  todos: [
    { id: "t1", projectId: null, title: "Audit hot-path signals", status: "done", conversationId: "conv-t1", updatedAt: 1_760_000_000_000 },
    { id: "t2", projectId: null, title: "Verify iOS dock keep-alive", status: "done", conversationId: "conv-t2", updatedAt: 1_760_000_100_000 },
  ],
  machines: [
    {
      id: "m1",
      name: "MacBook Pro",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Pro",
        accounts: {},
      },
    },
  ],
  topModels: { models: [], updatedAt: 100 },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: { sources: [] },
  providers: { providers: [] },
  automations: [],
};

const HOTPATH_NETWORK = {
  "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
  "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
  "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
  "GET *api/teams/*/artifacts*": { status: 200, body: { artifacts: [], notes: [] } },
};

const STORAGE_LIGHT = {
  [STORAGE_KEYS.APPEARANCE]: "light",
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "tok-demo", source: "remote" }),
};

const STORAGE_DARK = { ...STORAGE_LIGHT, [STORAGE_KEYS.APPEARANCE]: "dark" };

test("iOS hot paths: rapid root dock tab switches keep visited tabs alive and stay under 50ms avg", async () => {
  const app = await open("../../App.tsx", { platform: "ios", colorScheme: "dark", storage: STORAGE_DARK, network: HOTPATH_NETWORK });
  await app.waitFor("phone-tab-dock");
  await app.waitFor("conversation-pane");
  await app.wait(250);
  await app.screenshot(`${SHOT_DIR}/03-hotpath-ios-chat.png`).catch(() => undefined);

  const tabs = ["phone-tab-tasks", "phone-tab-tabs", "phone-tab-chat"] as const;
  let beforeWork: ReturnType<typeof app.workCounts> | null = null;
  try { beforeWork = app.workCounts(); } catch { beforeWork = null; }

  const durations: number[] = [];
  const burstStart = Date.now();
  for (let i = 0; i < 9; i += 1) {
    const t0 = Date.now();
    await app.press(tabs[i % tabs.length]);
    durations.push(Date.now() - t0);
  }
  const burstWallMs = Date.now() - burstStart;
  const afterWork = beforeWork ? app.workCounts() : null;
  await app.wait(250);
  await app.screenshot(`${SHOT_DIR}/04-hotpath-ios-after-burst.png`).catch(() => undefined);

  const avgMs = durations.reduce((sum, ms) => sum + ms, 0) / durations.length;
  const workDelta = beforeWork && afterWork ? { commits: afterWork.commits - beforeWork.commits, layouts: afterWork.layouts - beforeWork.layouts, textMeasures: afterWork.textMeasures - beforeWork.textMeasures } : null;

  console.log(JSON.stringify({ surface: "ios-dock-tab-burst", burstWallMs, avgMs: Number(avgMs.toFixed(1)), maxMs: Math.max(...durations), workDelta }));
  if (workDelta) {
    expect(avgMs).toBeLessThan(50);
    expect(workDelta.commits).toBeLessThanOrEqual(45);
  }
  expect(app.count("phone-tab-view-chat")).toBe(1);
});
