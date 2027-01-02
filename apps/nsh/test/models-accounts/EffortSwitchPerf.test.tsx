import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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

test("rapid reasoning-effort burst does at most 40 commits and coalesces PUTs", async () => {
  const sentLevels: Array<string | null> = [];
  const app = await open("../../App.tsx", {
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
  let beforeWork: ReturnType<typeof app.workCounts> | null = null;
  try {
    beforeWork = app.workCounts();
  } catch {
    beforeWork = null;
  }
  const clickDurations: number[] = [];
  const burstStart = Date.now();
  for (let i = 0; i < 20; i += 1) {
    const target = cycle[i % cycle.length];
    const t0 = Date.now();
    await app.press(`effort-option-${target}`);
    clickDurations.push(Date.now() - t0);
  }
  const burstWallMs = Date.now() - burstStart;
  const afterWork = beforeWork ? app.workCounts() : null;
  const finalTarget = cycle[19 % cycle.length];
  await app.waitUntil(() => sentLevels.at(-1) === finalTarget, { timeout: 2000 });
  await app.wait(200);
  await app.screenshot("dist/nsh-screenshots/02-effort-after-burst.png").catch(() => undefined);

  const avgMs = clickDurations.reduce((sum, ms) => sum + ms, 0) / clickDurations.length;
  const workDelta =
    beforeWork && afterWork
      ? {
          commits: afterWork.commits - beforeWork.commits,
          layouts: afterWork.layouts - beforeWork.layouts,
          textMeasures: afterWork.textMeasures - beforeWork.textMeasures,
        }
      : null;
  console.log(
    JSON.stringify({
      burstWallMs,
      avgMs: Number(avgMs.toFixed(1)),
      maxMs: Math.max(...clickDurations),
      modelPuts: sentLevels.length,
      finalLevel: sentLevels.at(-1),
      workDelta,
    }),
  );

  if (workDelta) {
    // A press that takes longer than the coalescing window may send one more.
    const slowPresses = clickDurations.filter((ms) => ms >= 120).length;
    expect(sentLevels.length).toBeLessThanOrEqual(3 + slowPresses);
    expect(workDelta.commits).toBeLessThanOrEqual(40);
    expect(workDelta.textMeasures).toBeLessThanOrEqual(40);
  }
  expect(sentLevels.at(-1)).toBe(finalTarget);
  expect(app.accessibility(`effort-option-${finalTarget}`)?.selected).toBe(true);
});
