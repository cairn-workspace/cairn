import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const HOST_URL = "https://cairn.test";

const delayedJson = (body: unknown, delay: number): StubResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: "",
  parts: [{ delay, body: JSON.stringify(body) }],
  open: false,
});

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
          {
            id: "gemini-helium",
            name: "Gemini Helium",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "high",
          },
        ],
      },
    ],
  },
  providers: { providers: [] },
};

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
    // Headless Linux CI may not provide a native compositor.
  }
}

test("cold-start loading state renders skeleton and hides empty/effort-fixed copy", async () => {
  const app = await open("./test/model-picker-loading-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
  });
  await app.waitFor("model-picker-browser");
  await app.waitFor("model-picker-loading");
  expect(app.shows("skeleton-rows")).toBe(true);
  expect(app.shows("effort-loading")).toBe(true);
  expect(app.shows("effort-fixed")).toBe(false);
  const allText = app.texts().join(" ");
  expect(allText).not.toContain("没有匹配的模型");
  expect(allText).not.toContain("由模型决定");
  await maybeShoot(app, "pr3-picker-loading");
});

test("cached models render immediately in picker popover", async () => {
  const app = await open("./test/model-picker-loaded-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
  });
  await app.waitFor("model-picker-browser");
  await app.waitFor("model-option-gemini-helium");
  expect(app.shows("model-option-gemini-neon")).toBe(true);
  expect(app.shows("skeleton-rows")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("没有匹配的模型");
  await maybeShoot(app, "pr3-picker-loaded");
});

test("switching model with slow PUT /model keeps divider anchored before immediately sent message", async () => {
  const messages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    { id: "m1", role: "user", content: "先前的消息", createdAt: 1000 },
    { id: "m2", role: "assistant", content: "收到。", createdAt: 2000 },
  ];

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
      "GET *conversations/c1/messages*": () => ({ status: 200, body: { messages: [...messages] } }),
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "PUT *api/teams/team-demo/chief/threads/c1/model": delayedJson({ ok: true }, 400),
      "POST *conversations/c1/messages*": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { text?: string; content?: string };
        const msg = {
          id: "m3",
          role: "user",
          content: body.text ?? body.content ?? "测试",
          createdAt: 3000,
        };
        messages.push(msg);
        return { status: 200, body: { message: msg } };
      },
      "POST *api/teams/team-demo/chief/threads/c1/messages*": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { text?: string; content?: string };
        const msg = {
          id: "m3",
          role: "user",
          content: body.text ?? body.content ?? "测试",
          createdAt: 3000,
        };
        messages.push(msg);
        return { status: 200, body: { message: msg } };
      },
    },
  });

  await app.waitFor("text:收到。");
  await app.press("model-picker-trigger");
  await app.waitFor("model-option-gemini-helium");
  await app.press("model-option-gemini-helium");

  // Send "测试" immediately while PUT /model is still in flight (400ms delay)
  await app.type("composer-input", "测试");
  await app.keyboard.press("Enter");
  await app.waitFor("text:测试");

  // Wait for the slow PUT /model to resolve and mount the divider
  await app.waitFor("text:已切换到 Gemini Helium");
  await maybeShoot(app, "pr3-switch-anchor");

  const dividerBounds = app.layout("text:已切换到 Gemini Helium");
  const testMsgBounds = app.layout("text:测试");
  expect(dividerBounds).toBeTruthy();
  expect(testMsgBounds).toBeTruthy();
  expect(dividerBounds!.y).toBeLessThan(testMsgBounds!.y);
});

test("rapid Low -> Medium -> High clicks coalesce to final high with zero error toast", async () => {
  const sentLevels: Array<string | null> = [];
  const app = await open("./test/model-switch-coalesce-entry.tsx", {
    platform: "macos",
    width: 400,
    height: 200,
    network: {
      "PUT *api/teams/team-demo/chief/threads/c1/model": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as {
          model?: { thinkingLevel?: string | null };
          thinkingLevel?: string | null;
        };
        const level = body.model?.thinkingLevel ?? body.thinkingLevel ?? null;
        sentLevels.push(level);
        if (level === "medium") {
          return { status: 500, body: { error: "stale intermediate failure" } };
        }
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("run-burst");
  await app.press("run-burst");
  await app.waitUntil(() => sentLevels.length >= 1, { timeout: 2000 });
  await app.waitUntil(() => app.texts().includes("done"), { timeout: 2000 });

  expect(sentLevels).toEqual(["high"]);
  expect(app.texts()).toContain("high");
  expect(app.texts().join(" ")).not.toContain("stale intermediate failure");
  expect(app.texts().join(" ")).not.toContain("切换失败");
});

test("stale failed in-flight switch does not revert newer effort selection or show error toast", async () => {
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
        const level = body.model?.thinkingLevel ?? body.thinkingLevel ?? null;
        sentLevels.push(level);
        if (level === "medium") {
          return {
            status: 500,
            headers: { "content-type": "application/json" },
            body: "",
            parts: [{ delay: 1200, body: JSON.stringify({ error: "late stale boom" }) }],
            open: false,
          };
        }
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("effort-option-medium");

  await app.press("effort-option-medium");
  await app.waitUntil(() => sentLevels.includes("medium"), { timeout: 2000 });
  // Press high while medium's 500 response is still in flight (250ms)
  await app.press("effort-option-high");
  await app.waitUntil(() => sentLevels.includes("high"), { timeout: 2000 });
  await new Promise((r) => setTimeout(r, 150));

  expect(app.accessibility("effort-option-high")?.selected).toBe(true);
  expect(app.texts().join(" ")).not.toContain("late stale boom");
  expect(app.texts().join(" ")).not.toContain("切换失败");
});
