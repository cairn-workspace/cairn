import { expect, type OpenOptions, test } from "nsh/test";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

interface MockProvider {
  id: string;
  providerId: string;
  label: string;
  api: string;
  baseUrl: string;
  authHeader: boolean;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  models: Array<{ id: string; name: string }>;
}

function makeBootstrap(providers: MockProvider[]) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Ian" },
    projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
    todos: [],
    machines: [],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    coordinatorChief: { threadId: "c1" },
    providers: { providers },
    models: {
      groups: providers.map((p) => ({
        key: p.providerId,
        label: p.label,
        runnable: true,
        models: p.models.map((m) => ({
          provider: p.providerId,
          modelId: m.id,
          label: m.name,
          available: true,
        })),
      })),
    },
  };
}

async function openModelsSettings(providers: MockProvider[], extraNetwork: Network = {}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: makeBootstrap(providers) }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *machines/self": { status: 200, body: { machineId: "mba" } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      ...extraNetwork,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  return app;
}

test("API-key provider card displays masked key, supports edit with stable error retry, and delete", async () => {
  const state: MockProvider[] = [
    {
      id: "prov-mm-1",
      providerId: "minimax-cn",
      label: "MiniMax (China)",
      api: "anthropic-messages",
      baseUrl: "https://api.minimaxi.com/anthropic",
      authHeader: false,
      hasApiKey: true,
      apiKeyMask: "sk-c••••9999",
      models: [{ id: "MiniMax-M2.7", name: "MiniMax-M2.7" }],
    },
  ];
  const patches: Array<Record<string, unknown>> = [];
  const deletes: string[] = [];
  let failNextPatch = true;

  const app = await openModelsSettings(state, {
    "PATCH *providers/prov-mm-1": (req) => {
      const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      patches.push(body);
      if (failNextPatch) {
        failNextPatch = false;
        return { status: 500, body: { error: "Temporary network error" } };
      }
      const p = state[0];
      if (p) {
        if (typeof body.label === "string") p.label = body.label;
        if (typeof body.baseUrl === "string") p.baseUrl = body.baseUrl;
        if (typeof body.api === "string") p.api = body.api;
        if (typeof body.authHeader === "boolean") p.authHeader = body.authHeader;
        if (Array.isArray(body.models)) {
          p.models = body.models as Array<{ id: string; name: string }>;
        }
      }
      return { status: 200, body: p };
    },
    "DELETE *providers/prov-mm-1": (req) => {
      deletes.push(req.url);
      state.splice(0, state.length);
      return { status: 200, body: { ok: true } };
    },
  });

  await app.waitFor("api-key-provider-card-minimax-cn");
  expect(app.texts().join(" ")).toContain("sk-c••••9999");
  expect(app.texts().join(" ")).toContain("x-api-key");
  expect(app.texts().join(" ")).toContain("https://api.minimaxi.com/anthropic");

  await app.press("api-key-provider-edit-minimax-cn");
  await app.waitFor("api-key-provider-edit-sheet");

  await app.fill("api-key-provider-edit-url", "https://api.minimax.io/anthropic");
  await app.fill("api-key-provider-edit-models", "MiniMax-M2.7, MiniMax-M2.5");

  await assertStableAcrossTransition(
    app,
    ["api-key-provider-edit-sheet-confirm", "api-key-provider-edit-sheet-cancel"],
    async () => {
      await app.press("api-key-provider-edit-sheet-confirm");
      await app.waitFor("api-key-provider-edit-sheet-error");
    },
    { label: "edit-provider-error-slot" },
  );

  await app.press("api-key-provider-edit-sheet-retry");
  await app.waitUntil(() => !app.shows("api-key-provider-edit-sheet"));

  expect(patches.length).toBe(2);
  expect(patches[1]).toMatchObject({
    baseUrl: "https://api.minimax.io/anthropic",
    api: "anthropic-messages",
    authHeader: false,
    models: [
      { id: "MiniMax-M2.7", name: "MiniMax-M2.7" },
      { id: "MiniMax-M2.5", name: "MiniMax-M2.5" },
    ],
  });
  await app.waitUntil(() => app.texts().join(" ").includes("https://api.minimax.io/anthropic"));

  await app.press("api-key-provider-menu-minimax-cn");
  await app.pressMenuItem("delete");
  await app.waitFor("api-key-provider-delete-sheet");
  await app.press("api-key-provider-delete-sheet-confirm");
  await app.waitUntil(() => !app.shows("api-key-provider-delete-sheet"));
  expect(deletes.length).toBe(1);
});

test("Add Provider sheet sends authHeader=false for minimax-cn and shows China endpoint hint", async () => {
  const created: Array<Record<string, unknown>> = [];
  const app = await openModelsSettings([], {
    "POST *providers": (req) => {
      const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      created.push(body);
      return { status: 201, body: { id: "prov-new", ...body } };
    },
  });

  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  await app.press("provider-tab-api");
  await app.waitFor("provider-preset-search");
  await app.fill("provider-preset-search", "minimax-cn");
  await app.waitFor("provider-preset-minimax-cn");
  await app.press("provider-preset-minimax-cn");
  await app.waitFor("provider-preset-hint");
  expect(app.texts().join(" ")).toContain("api.minimaxi.com");

  await app.fill("provider-api-key", "sk-cp-test-key-1234");
  await app.press("provider-api-save");
  await app.waitUntil(() => !app.shows("provider-sheet"));

  expect(created.length).toBe(1);
  expect(created[0]).toMatchObject({
    providerId: "minimax-cn",
    api: "anthropic-messages",
    authHeader: false,
  });
  const modelIds = ((created[0]?.models as Array<{ id: string }>) ?? []).map((m) => m.id);
  expect(modelIds).not.toContain("DeepSeek-Flash");
});
