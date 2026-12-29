import { expect, test } from "nsh/test";
import { providerOrderBodySchema } from "../../../../packages/shared/src/models/provider-order";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

function modelsBootstrap(overrides: Record<string, unknown> = {}) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
    topModels: { models: [], updatedAt: 100 },
    modelSources: { sources: [] },
    ...overrides,
  };
}

async function openModelsSection(
  bootstrap: Record<string, unknown>,
  extraNetwork: Record<string, { status: number; body: unknown } | ((req: { body?: string | null }) => { status: number; body: unknown })> = {},
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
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

test("unimported detected CLI slots do not appear in provider list and 0 providers renders the centered empty card", async () => {
  const app = await openModelsSection(
    modelsBootstrap({
      machines: [
        {
          id: "m1",
          name: "Ian's MacBook Air",
          kind: "local",
          online: true,
          capabilities: {
            osPlatform: "darwin",
            computerName: "Ian's MacBook Air",
            accounts: {
              claude: { accounts: [], detected: { identity: "ian@claude.local" }, canSignIn: true },
              codex: { accounts: [], detected: { identity: "ian@openai.local" }, canSignIn: true },
              antigravity: { accounts: [], detected: { identity: "ian@google.local" }, canSignIn: true },
              opencode: { accounts: [], detected: { identity: "ian@opencode.local" }, canSignIn: true },
              cursor: { accounts: [], detected: { identity: "ian@cursor.local" }, canSignIn: true },
              qwen: { accounts: [], detected: { identity: "ian@qwen.local" }, canSignIn: true },
              kimi: { accounts: [], detected: { identity: "ian@kimi.local" }, canSignIn: true },
            },
          },
        },
      ],
    }),
  );

  await app.waitFor("models-empty-sources");
  for (const key of ["claude", "codex", "antigravity", "opencode", "cursor", "qwen", "kimi"]) {
    expect(app.shows(`source-${key}`)).toBe(false);
  }
  const allText = app.texts().join(" ");
  expect(allText).toContain("还没有接入模型服务商");
  expect(allText).toContain("接入订阅账号、API Key 或本地模型后即可开始对话");
  expect(app.shows("models-empty-import-slot")).toBe(true);
  expect(app.shows("provider-add")).toBe(true);
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  expect(app.shows("provider-sheet")).toBe(true);
});

test("drag-reordering providers sends canonical prefixed keys validated by providerOrderBodySchema and respects saved prefixed and legacy order", async () => {
  const savedPayloads: unknown[] = [];
  const app = await openModelsSection(
    modelsBootstrap({
      machines: [
        {
          id: "m1",
          name: "Office Mac mini",
          kind: "local",
          online: true,
          capabilities: {
            osPlatform: "darwin",
            accounts: {
              claude: {
                activeAccountId: "c1",
                canSignIn: true,
                accounts: [{ id: "c1", identity: "ian@anthropic.example", state: "signed-in" }],
              },
              codex: {
                activeAccountId: "x1",
                canSignIn: true,
                accounts: [{ id: "x1", identity: "ian@openai.example", state: "signed-in" }],
              },
            },
          },
        },
      ],
      providers: {
        providers: [
          {
            id: "prov-ds",
            providerId: "deepseek",
            label: "DeepSeek",
            enabled: true,
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
        ],
      },
      modelSources: {
        sources: [
          {
            provider: "claude",
            providerLabel: "Claude",
            runtime: "claude-code",
            runnable: true,
            models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
          },
          {
            provider: "codex",
            providerLabel: "Codex",
            runtime: "codex",
            runnable: true,
            models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
          },
          {
            provider: "deepseek",
            providerLabel: "DeepSeek",
            runtime: "pi",
            runnable: true,
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
        ],
      },
    }),
    {
      "PUT *api/teams/team-demo/provider-order": (req) => {
        const parsed = JSON.parse(String(req.body ?? "{}"));
        savedPayloads.push(parsed);
        const checked = providerOrderBodySchema.safeParse(parsed);
        return checked.success
          ? { status: 200, body: { order: checked.data.order } }
          : { status: 400, body: { error: "invalid provider order" } };
      },
    },
  );

  await app.waitFor("source-claude");
  await app.waitFor("source-codex");
  await app.waitFor("source-deepseek");

  const yOf = (key: string) => app.layout(`source-${key}`)!.y;
  expect(yOf("claude") < yOf("codex")).toBe(true);
  expect(yOf("codex") < yOf("deepseek")).toBe(true);

  const claudeBox = app.layout("source-claude")!;
  const codexBox = app.layout("source-codex")!;
  const dy = claudeBox.y + 4 - (codexBox.y + codexBox.height / 2);
  await app.drag("source-codex", { y: dy });

  await app.waitUntil(() => savedPayloads.length === 1);
  const payload = savedPayloads[0];
  const checked = providerOrderBodySchema.safeParse(payload);
  expect(checked.success).toBe(true);
  expect(payload).toEqual({
    order: ["subscription:codex", "subscription:claude", "provider:prov-ds"],
  });
  await app.waitUntil(() => yOf("codex") < yOf("claude"));

  const reloaded = await openModelsSection(
    modelsBootstrap({
      providerOrder: ["provider:prov-ds", "subscription:codex", "subscription:claude"],
      machines: [
        {
          id: "m1",
          name: "Office Mac mini",
          kind: "local",
          online: true,
          capabilities: {
            osPlatform: "darwin",
            accounts: {
              claude: {
                activeAccountId: "c1",
                accounts: [{ id: "c1", identity: "ian@anthropic.example", state: "signed-in" }],
              },
              codex: {
                activeAccountId: "x1",
                accounts: [{ id: "x1", identity: "ian@openai.example", state: "signed-in" }],
              },
            },
          },
        },
      ],
      providers: {
        providers: [
          {
            id: "prov-ds",
            providerId: "deepseek",
            label: "DeepSeek",
            enabled: true,
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
        ],
      },
      modelSources: {
        sources: [
          { provider: "claude", providerLabel: "Claude", runtime: "claude-code", runnable: true, models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] },
          { provider: "codex", providerLabel: "Codex", runtime: "codex", runnable: true, models: [{ id: "gpt-5.4", name: "GPT-5.4" }] },
          { provider: "deepseek", providerLabel: "DeepSeek", runtime: "pi", runnable: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] },
        ],
      },
    }),
  );
  await reloaded.waitFor("source-deepseek");
  expect(reloaded.layout("source-deepseek")!.y < reloaded.layout("source-codex")!.y).toBe(true);
  expect(reloaded.layout("source-codex")!.y < reloaded.layout("source-claude")!.y).toBe(true);
});

test("drag-reorder is disabled when there is only 1 connected provider", async () => {
  const savedPayloads: unknown[] = [];
  const app = await openModelsSection(
    modelsBootstrap({
      machines: [
        {
          id: "m1",
          name: "Office Mac mini",
          kind: "local",
          online: true,
          capabilities: {
            osPlatform: "darwin",
            accounts: {
              claude: {
                activeAccountId: "c1",
                accounts: [{ id: "c1", identity: "ian@anthropic.example", state: "signed-in" }],
              },
            },
          },
        },
      ],
      modelSources: {
        sources: [
          {
            provider: "claude",
            providerLabel: "Claude",
            runtime: "claude-code",
            runnable: true,
            models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
          },
        ],
      },
    }),
    {
      "PUT *api/teams/team-demo/provider-order": (req) => {
        savedPayloads.push(JSON.parse(String(req.body ?? "{}")));
        return { status: 200, body: { order: [] } };
      },
    },
  );

  await app.waitFor("source-claude");
  expect(app.shows("models-empty-sources")).toBe(false);
  await app.drag("source-claude", { y: 40 });
  await app.wait(100);
  expect(savedPayloads).toEqual([]);
});
