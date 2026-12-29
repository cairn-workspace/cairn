import { expect, type OpenOptions, test } from "nsh/test";
import { sourceBrand } from "../../src/lib/brand-identity";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const LONG = "hf.co/unsloth/Qwen3-Coder-Next-80B-A3B-Instruct-GGUF:UD-Q4_K_XL-with-a-very-long-suffix";

async function openLocal(network: Network, bootstrap: Record<string, unknown> = {}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          providers: { providers: [] },
          ...bootstrap,
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      ...network,
    },
  });
  await app.waitFor("cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-choice-ollama");
  await app.press("provider-choice-ollama");
  await app.waitFor("provider-local-url");
  return app;
}

type App = Awaited<ReturnType<typeof openLocal>>;
const says = (app: App, text: string) => app.waitUntil(() => app.texts().some((t) => t.includes(text)));
const tags = (...names: string[]) => ({ status: 200, body: { models: names.map((name) => ({ name })) } });
const list = (...ids: string[]) => ({ status: 200, body: { object: "list", data: ids.map((id) => ({ id })) } });
const sent = (app: App, method: string) =>
  app.requests().filter((r) => r.method === method && r.url.includes("/api/teams/team-demo/providers")).map((r) => JSON.parse(r.body ?? "{}"));

test("lists what Ollama really has, long names included, and connects every chat model", async () => {
  const names = [LONG, ...Array.from({ length: 14 }, (_, i) => `model-${i}:7b`)];
  const app = await openLocal({
    "GET http://localhost:11434/api/tags": tags(...names, "nomic-embed-text:latest"),
    "POST *api/teams/team-demo/providers": { status: 201, body: { id: "prov-1" } },
  });
  await says(app, "15 个模型");
  expect(app.texts()).toContain(LONG);
  expect(app.texts().join(" ")).not.toContain("qwen2.5-coder:32b");
  await says(app, "向量模型");
  await app.press("provider-local-save");
  await app.waitUntil(() => sent(app, "POST").length === 1);
  const [body] = sent(app, "POST");
  expect(body.providerId).toBe("ollama-local");
  expect(body.baseUrl).toBe("http://localhost:11434/v1");
  expect(body.models).toEqual(names.map((id) => ({ id, name: id })));
});

test("says when nothing answers, and when the server is there but has no model", async () => {
  let up = false;
  const app = await openLocal({
    "GET http://localhost:11434/api/tags": () => (up ? tags() : { error: "connection refused" }),
  });
  await says(app, "连不上");
  up = true;
  await app.press("provider-local-find");
  await says(app, "还没有下载模型");
  expect(app.shows("local-model-list")).toBe(false);
});

test("gives up on an address that never answers", async () => {
  const app = await openLocal({ "GET http://localhost:11434/api/tags": { status: 200, body: { models: [] }, delay: 60_000 } });
  await app.waitUntil(() => app.texts().some((t) => t.includes("没有回应")), { timeout: 8000 });
});

test("LM Studio and other OpenAI servers are asked at /v1/models, with or without /v1 in the address", async () => {
  const app = await openLocal({
    "GET http://localhost:11434/api/tags": { error: "connection refused" },
    "GET http://localhost:1234/v1/models": list("qwen3-coder-30b", "text-embedding-nomic-embed-text-v1.5"),
    "GET http://10.0.0.8:8000/v1/models": (request) =>
      request.headers.authorization === "Bearer secret-demo" ? list("served-model") : { status: 401, body: {} },
    "POST *api/teams/team-demo/providers": { status: 201, body: { id: "prov-1" } },
  });
  await app.press("local-preset-lmstudio");
  await says(app, "qwen3-coder-30b");
  expect(app.texts()).not.toContain("text-embedding-nomic-embed-text-v1.5");

  await app.press("local-preset-custom");
  await app.waitFor("provider-local-key");
  await app.clear("provider-local-url");
  await app.type("provider-local-url", "10.0.0.8:8000/v1/");
  await app.press("provider-local-find");
  await says(app, "API Key");
  await app.type("provider-local-key", "secret-demo");
  await app.press("provider-local-find");
  await says(app, "served-model");
  await app.press("provider-local-save");
  await app.waitUntil(() => sent(app, "POST").length === 1);
  expect(sent(app, "POST")[0].baseUrl).toBe("http://10.0.0.8:8000/v1");
  expect(sent(app, "POST")[0].apiKey).toBe("secret-demo");
});

test("a late answer for another service is dropped", async () => {
  const app = await openLocal({
    "GET http://localhost:11434/api/tags": { ...tags("late-ollama"), delay: 400 },
    "GET http://localhost:1234/v1/models": list("lm-model"),
  });
  await app.press("local-preset-lmstudio");
  await says(app, "lm-model");
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(app.texts()).not.toContain("late-ollama");
});

test("coming back to a connected service shows its address and updates it instead of adding a second one", async () => {
  const app = await openLocal(
    {
      "GET http://192.168.1.9:11434/api/tags": tags("llama4:scout", "new-model:1b"),
      "PATCH *api/teams/team-demo/providers/prov-1": { status: 200, body: { id: "prov-1" } },
    },
    {
      providers: {
        providers: [{ id: "prov-1", providerId: "ollama-local", label: "Ollama 本地模型", baseUrl: "http://192.168.1.9:11434/v1", enabled: true, models: [{ id: "llama4:scout", name: "llama4:scout" }] }],
      },
    },
  );
  await says(app, "new-model:1b");
  expect(app.texts()).toContain("更新");
  await app.press("provider-local-save");
  await app.waitUntil(() => sent(app, "PATCH").length === 1);
  expect(sent(app, "PATCH")[0].models).toHaveLength(2);
  expect(sent(app, "POST")).toEqual([]);
});

test("says so when tasks run on another machine than the one that was probed", async () => {
  const app = await openLocal(
    { "GET http://localhost:11434/api/tags": tags("a:1b"), "GET http://100.64.0.9:11434/api/tags": tags("a:1b") },
    { machines: [{ id: "m1", name: "Office Mac mini", online: true }] },
  );
  await app.waitFor("local-elsewhere");
  await says(app, "Office Mac mini");
  await says(app, "Tailscale");
  await app.clear("provider-local-url");
  await app.type("provider-local-url", "http://100.64.0.9:11434");
  await app.waitUntil(() => !app.texts().some((t) => t.includes("局域网或 Tailscale")));
  expect(app.shows("local-elsewhere")).toBe(true);
});

test("an API key preset sends its models in the shape the server accepts", async () => {
  const app = await openLocal({
    "GET http://localhost:11434/api/tags": tags(),
    "POST *api/teams/team-demo/providers": { status: 201, body: { id: "prov-2" } },
  });
  await app.press("provider-choice-api");
  await app.waitFor("provider-api-key");
  await app.type("provider-api-key", "sk-demo");
  await app.press("provider-api-save");
  await app.waitUntil(() => sent(app, "POST").length === 1);
  const { models } = sent(app, "POST")[0];
  expect(models.length).toBeGreaterThan(0);
  for (const model of models) expect(model.name).toBe(model.id);
});

test("a service that was just connected is the one shown, under its own mark", async () => {
  const provider = { id: "prov-1", providerId: "ollama-local", label: "Ollama 本地模型", baseUrl: "http://localhost:11434/v1", enabled: true, models: [{ id: "llama4:scout", name: "llama4:scout" }] };
  const source = (key: string, label: string, models: unknown[]) => ({ provider: key, providerLabel: label, runnable: true, models });
  let connected = false;
  const app = await openLocal(
    {
      "GET http://localhost:11434/api/tags": tags("llama4:scout"),
      "POST *api/teams/team-demo/providers": () => {
        connected = true;
        return { status: 201, body: { id: "prov-1" } };
      },
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          providers: { providers: connected ? [provider] : [] },
          modelSources: { sources: [source("deepseek", "DeepSeek", [{ id: "deepseek-chat", name: "DeepSeek Chat" }]), ...(connected ? [source("ollama-local", "Ollama 本地模型", provider.models)] : [])] },
        },
      }),
    },
    {},
  );
  await says(app, "llama4:scout");
  await app.press("provider-local-save");
  await app.waitUntil(() => app.shows("id:model-favorite-llama4:scout"));
  expect(sourceBrand("ollama-local")).toEqual({ kind: "mark", key: "ollama" });
});
