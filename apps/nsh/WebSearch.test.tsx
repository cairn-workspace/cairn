import { expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import type { WebSearchConfigResponse, WebSearchProviderStatus } from "../../packages/shared/src/web-search";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const ORDER = ["tavily", "brave", "exa", "perplexity", "serper", "firecrawl", "bocha", "jina", "searxng"] as const;
const LABELS: Record<string, string> = { tavily: "Tavily", brave: "Brave Search", exa: "Exa", searxng: "SearXNG" };

const engine = (provider: (typeof ORDER)[number], more: Partial<WebSearchProviderStatus> = {}): WebSearchProviderStatus => ({
  provider,
  label: LABELS[provider] ?? provider,
  secretName: `WEB_${provider}`,
  configured: false,
  hasApiKey: false,
  enabled: true,
  requiresApiKey: provider !== "searxng",
  requiresBaseUrl: provider === "searxng",
  baseUrl: null,
  ...more,
});

const config = (ready: Partial<Record<(typeof ORDER)[number], Partial<WebSearchProviderStatus>>> = {}, primaryProvider: WebSearchConfigResponse["primaryProvider"] = null): WebSearchConfigResponse => ({
  primaryProvider,
  fallbackOrder: [...ORDER],
  providers: ORDER.map((id) => engine(id, ready[id])),
});

const KEYED = { configured: true, hasApiKey: true };
const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");

async function start(network: Network) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [] } },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced-toggle");
  await app.press("settings-nav-web-search");
  return app;
}

const page = (body: WebSearchConfigResponse) => ({ "GET *api/teams/team-demo/web-search": { status: 200, body } });

test("the route offers automatic and only the engines that are set up", async () => {
  const app = await start(page(config({ exa: KEYED, brave: KEYED }, "exa")));
  await app.waitFor("web-search-routing");
  expect(app.shows("先用 Exa，不成功时依次换 Brave Search。")).toBe(true);
  await app.press("web-search-routing");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["自动", "Brave Search", "Exa"]);
});

test("an engine that is switched off takes no part in the route", async () => {
  const app = await start(page(config({ exa: { ...KEYED, enabled: false }, brave: KEYED }, "exa")));
  await app.waitFor("web-search-routing");
  expect(app.shows("只用 Brave Search，它不成功时没有别的可换。")).toBe(true);
  expect(app.shows("已停用")).toBe(true);
});

test("with nothing set up the page says so and keeps the route in view", async () => {
  const app = await start(page(config()));
  await app.waitFor("web-search-routing");
  expect(app.shows("还没有配置搜索引擎，任务只能用 Agent 自带的搜索。")).toBe(true);
  expect(app.enabled("web-search-routing")).toBe(false);
});

test("choosing an engine saves it as the first one", async () => {
  const saved: unknown[] = [];
  const app = await start({
    ...page(config({ exa: KEYED, brave: KEYED })),
    "PUT *api/teams/team-demo/web-search": (request) => {
      saved.push(bodyOf(request));
      return { status: 200, body: config({ exa: KEYED, brave: KEYED }, "exa") };
    },
  });
  await app.waitFor("web-search-routing");
  expect(app.shows("先用 Brave Search，不成功时依次换 Exa。")).toBe(true);
  await app.press("web-search-routing");
  await app.chooseMenuItem("Exa");
  await app.waitUntil(() => app.shows("先用 Exa，不成功时依次换 Brave Search。"));
  expect(saved).toEqual([{ primaryProvider: "exa" }]);
});

test("a stored key is never shown, and a new one is what gets saved", async () => {
  const saved: unknown[] = [];
  const app = await start({
    ...page(config({ exa: KEYED })),
    "PUT *api/teams/team-demo/web-search": (request) => {
      saved.push(bodyOf(request));
      return { status: 200, body: config({ exa: KEYED }) };
    },
  });
  await app.waitFor("web-search-config-exa");
  await app.press("web-search-config-exa");
  await app.waitFor("web-search-key-input");
  expect(app.value("web-search-key-input") ?? "").toBe("");
  expect(app.shows("密钥已保存")).toBe(true);
  expect(app.enabled("web-search-sheet-confirm")).toBe(false);
  await app.type("web-search-key-input", " fresh-key ");
  await app.press("web-search-sheet-confirm");
  await app.waitUntil(() => saved.length === 1);
  expect(saved[0]).toEqual({ engines: { exa: { enabled: true, apiKey: "fresh-key" } } });
  await app.waitUntil(() => !app.shows("web-search-key-input"));
});

test("removing an engine clears its key and stops it being first", async () => {
  const saved: unknown[] = [];
  const app = await start({
    ...page(config({ exa: KEYED, brave: KEYED }, "exa")),
    "PUT *api/teams/team-demo/web-search": (request) => {
      saved.push(bodyOf(request));
      return { status: 200, body: config({ brave: KEYED }) };
    },
  });
  app.onDialog(() => "移除");
  await app.waitFor("web-search-config-exa");
  await app.press("web-search-config-exa");
  await app.waitFor("web-search-remove");
  await app.press("web-search-remove");
  await app.waitUntil(() => saved.length === 1);
  expect(saved[0]).toEqual({ primaryProvider: null, engines: { exa: { clearApiKey: true } } });
  await app.waitUntil(() => app.shows("只用 Brave Search，它不成功时没有别的可换。"));
});

test("SearXNG is saved with its address and needs no key", async () => {
  const saved: unknown[] = [];
  const app = await start({
    ...page(config()),
    "PUT *api/teams/team-demo/web-search": (request) => {
      saved.push(bodyOf(request));
      return { status: 200, body: config({ searxng: { configured: true, baseUrl: "https://search.example.com" } }) };
    },
  });
  await app.waitFor("web-search-config-searxng");
  await app.press("web-search-config-searxng");
  await app.waitFor("web-search-endpoint-input");
  expect(app.enabled("web-search-sheet-confirm")).toBe(false);
  await app.type("web-search-endpoint-input", "https://search.example.com");
  await app.press("web-search-sheet-confirm");
  await app.waitUntil(() => saved.length === 1);
  expect(saved[0]).toEqual({ engines: { searxng: { enabled: true, baseUrl: "https://search.example.com" } } });
});

test("a failed save stays in the sheet with the reason", async () => {
  const app = await start({
    ...page(config()),
    "PUT *api/teams/team-demo/web-search": { status: 500, body: { error: "disk is full" } },
  });
  await app.waitFor("web-search-config-brave");
  await app.press("web-search-config-brave");
  await app.waitFor("web-search-key-input");
  await app.type("web-search-key-input", "k-1");
  await app.press("web-search-sheet-confirm");
  await app.waitFor("web-search-save-error");
  expect(app.shows("disk is full")).toBe(true);
  expect(app.value("web-search-key-input")).toBe("k-1");
});

const shown = (app: Awaited<ReturnType<typeof start>>) =>
  (app.nativeProps("web-search-test-result")?.props as { result?: { ok: boolean; title: string; detail: string } | null } | undefined)?.result ?? null;

test("a connection test sends the typed key and reports what the server measured", async () => {
  const sent: unknown[] = [];
  const app = await start({
    ...page(config()),
    "POST *api/teams/team-demo/web-search/test": (request) => {
      sent.push(bodyOf(request));
      return { status: 200, body: { ok: true, provider: "brave", latencyMs: 312, resultCount: 1, sampleTitle: "Cairn terrier" } };
    },
  });
  await app.waitFor("web-search-config-brave");
  await app.press("web-search-config-brave");
  await app.waitFor("web-search-test");
  expect(app.enabled("web-search-test")).toBe(false);
  await app.type("web-search-key-input", "k-1");
  await app.press("web-search-test");
  await app.waitUntil(() => shown(app) !== null);
  expect(sent).toEqual([{ provider: "brave", apiKey: "k-1" }]);
  expect(shown(app)).toMatchObject({ ok: true, title: "Brave Search 连接正常", detail: "312\u00a0ms · 返回 1 条结果：Cairn terrier" });
  await app.type("web-search-key-input", "2");
  await app.waitUntil(() => shown(app) === null);
});

test("a failed connection test shows the server's own reason, for a saved key too", async () => {
  const sent: unknown[] = [];
  const app = await start({
    ...page(config({ exa: KEYED })),
    "POST *api/teams/team-demo/web-search/test": (request) => {
      sent.push(bodyOf(request));
      return { status: 200, body: { ok: false, provider: "exa", latencyMs: 90, resultCount: 0, error: "HTTP 401: invalid API key" } };
    },
  });
  await app.waitFor("web-search-config-exa");
  await app.press("web-search-config-exa");
  await app.waitFor("web-search-test");
  await app.press("web-search-test");
  await app.waitUntil(() => shown(app) !== null);
  expect(sent).toEqual([{ provider: "exa" }]);
  expect(shown(app)).toMatchObject({ ok: false, title: "Exa 没有连上", detail: "HTTP 401: invalid API key" });
});

test("a page that cannot load says why and loads on retry", async () => {
  let up = false;
  const app = await start({
    "GET *api/teams/team-demo/web-search": () =>
      up ? { status: 200, body: config({ exa: KEYED }) } : { status: 503, body: { error: "server is restarting" } },
  });
  await app.waitFor("web-search-load-error");
  expect(app.shows("server is restarting")).toBe(true);
  up = true;
  await app.press("web-search-load-error-retry");
  await app.waitFor("web-search-routing");
});

test("closing settings closes the key sheet for good", async () => {
  const app = await start(page(config({ exa: KEYED })));
  await app.waitFor("web-search-config-exa");
  await app.press("web-search-config-exa");
  await app.waitFor("web-search-key-input");
  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.shows("settings-window"));
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-web-search");
  await app.waitFor("web-search-routing");
  expect(app.shows("web-search-key-input")).toBe(false);
});
