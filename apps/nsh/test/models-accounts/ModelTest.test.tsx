import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const bubble = (app: Awaited<ReturnType<typeof open>>) =>
  (app.nativeProps("model-test-deepseek-v4.1-result")?.props as { result?: { ok: boolean; title: string; detail: string } | null } | undefined)?.result ?? null;

const start = async (answer: { status: number; body: unknown }) => {
  const models = [{ id: "deepseek-v4.1", name: "DeepSeek V4.1 Flash" }];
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
          projects: [],
          todos: [],
          machines: [],
          providers: { providers: [{ id: "prov-1", providerId: "opencode", label: "OpenCode", enabled: true, baseUrl: "https://models.example.com/v1", models }] },
          modelSources: { sources: [{ provider: "opencode", providerLabel: "OpenCode", runnable: true, models }] },
        },
      },
      "POST *providers/prov-1/test": answer,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-models");
  await app.waitFor("source-opencode");
  await app.press("source-opencode");
  await app.waitFor("model-test-deepseek-v4.1");
  await app.press("model-test-deepseek-v4.1");
  await app.waitUntil(() => bubble(app) !== null);
  return app;
};

test("testing a model answers in the bubble beside it, without a toast", async () => {
  const app = await start({ status: 200, body: { ok: true, latencyMs: 312.4 } });
  expect(bubble(app)?.title).toBe("DeepSeek V4.1 Flash 可以用");
  expect(bubble(app)?.detail).toBe("用时 312 ms");
  expect(app.shows("DeepSeek V4.1 Flash 测试通过（312 ms）")).toBe(false);
});

test("a model that does not answer says why in the same bubble", async () => {
  const app = await start({ status: 200, body: { ok: false, error: "HTTP 401: the API key was revoked" } });
  expect(bubble(app)?.title).toBe("DeepSeek V4.1 Flash 没有回应");
  expect(bubble(app)?.detail).toBe("HTTP 401: the API key was revoked");
});
