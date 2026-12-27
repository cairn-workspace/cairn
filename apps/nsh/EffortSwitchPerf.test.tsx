import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const HOST_URL = "https://cairn.test";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "zh" },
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
  todos: [],
  machines: [
    {
      id: "m1",
      name: "MacBook Pro",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Pro",
        accounts: {
          antigravity: {
            activeAccountId: "a1",
            accounts: [{ id: "a1", label: "Personal", identity: "u@example.com", state: "signed-in" }],
            canSignIn: true,
          },
        },
      },
    },
  ],
  topModels: { models: [], updatedAt: 100 },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: {
    sources: [
      {
        runtime: "antigravity",
        provider: "antigravity",
        providerLabel: "Antigravity",
        installed: true,
        runnable: true,
        hostname: "MacBook Pro",
        machineId: "m1",
        models: [
          {
            id: "gemini-neon",
            name: "Gemini Neon",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "medium",
          },
        ],
      },
    ],
  },
  providers: { providers: [] },
  automations: [],
};

test("rapid reasoning-effort burst stays responsive (<50ms avg per click) and coalesces PUTs (<=3/20)", async () => {
  const sentLevels: Array<string | null> = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "tok-demo", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "PUT *api/teams/team-demo/chief/threads/c1/model": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as {
          model?: { thinkingLevel?: string | null };
          thinkingLevel?: string | null;
        };
        sentLevels.push(body.model?.thinkingLevel ?? body.thinkingLevel ?? null);
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("effort-option-medium");
  await app.screenshot("dist/nsh-screenshots/01-effort-picker-open.png").catch(() => undefined);

  const cycle = ["medium", "high", "low"] as const;
  const clickDurations: number[] = [];
  const burstStart = Date.now();
  for (let i = 0; i < 20; i += 1) {
    const target = cycle[i % cycle.length];
    const t0 = Date.now();
    await app.press(`effort-option-${target}`);
    clickDurations.push(Date.now() - t0);
    if (i < 19) await app.wait(50);
  }
  const burstWallMs = Date.now() - burstStart;
  await app.waitUntil(() => sentLevels.at(-1) === cycle[19 % cycle.length], { timeout: 2000 });
  await app.wait(200);
  await app.screenshot("dist/nsh-screenshots/02-effort-after-burst.png").catch(() => undefined);

  const avgMs = clickDurations.reduce((sum, ms) => sum + ms, 0) / clickDurations.length;
  console.log(
    JSON.stringify({
      burstWallMs,
      avgMs: Number(avgMs.toFixed(1)),
      maxMs: Math.max(...clickDurations),
      modelPuts: sentLevels.length,
      finalLevel: sentLevels.at(-1),
    }),
  );

  expect(avgMs).toBeLessThan(50);
  expect(sentLevels.length).toBeLessThanOrEqual(3);
  expect(app.accessibility(`effort-option-${cycle[19 % cycle.length]}`)?.selected).toBe(true);
});
