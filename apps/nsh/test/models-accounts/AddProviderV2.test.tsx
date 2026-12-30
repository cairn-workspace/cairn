import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const MACHINE_MBA = {
  id: "mba",
  name: "MacBook Air",
  kind: "local",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    computerName: "MacBook Air",
    accounts: {
      claude: { accounts: [], detected: { identity: "ian@cairn.dev" }, canSignIn: true },
      codex: { accounts: [], detected: { identity: "ian@openai.com" }, canSignIn: true },
      antigravity: { accounts: [], detected: { identity: "demo@example.com" }, canSignIn: true },
      codebuddy: { accounts: [], canSignIn: true },
      opencode: { accounts: [], canSignIn: true },
    },
  },
};

const MACHINE_MINI = {
  id: "mini",
  name: "Mac mini",
  kind: "remote",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    computerName: "Mac mini",
    accounts: {
      claude: { accounts: [], detected: { identity: "work@cairn.dev" }, canSignIn: true },
      doubao: { accounts: [], canSignIn: true },
    },
  },
};

const SERVER_ACCOUNTS_BODY = {
  accounts: {
    codex: { accounts: [], canSignIn: true },
    xai: { accounts: [], canSignIn: true },
  },
};

async function openAddProvider(machines: unknown[], network: Network = {}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Ian" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines,
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *machines/self": { status: 200, body: { machineId: "mba" } },
      "GET *machines/server/accounts": { status: 200, body: SERVER_ACCOUNTS_BODY },
      "GET http://localhost:11434/api/tags": { status: 200, body: { models: [{ name: "qwen2.5-coder:32b" }] } },
      ...network,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  return app;
}

test("detected accounts sort first with selective checkboxes and import only checked vendors", async () => {
  const started: { url: string; body: unknown }[] = [];
  const app = await openAddProvider([MACHINE_MBA], {
    "POST *machines/mba/accounts/*/login": (req) => {
      started.push({ url: req.url, body: JSON.parse(req.body ?? "{}") });
      const vendor = req.url.split("/accounts/")[1]?.split("/login")[0] ?? "v";
      return { status: 202, body: { loginId: `imp-${vendor}` } };
    },
    "GET *machines/mba/accounts/logins/*": (req) => {
      const loginId = req.url.split("/logins/")[1] ?? "imp";
      return { status: 200, body: { state: "completed", accountId: `acct-${loginId}` } };
    },
  });

  await app.waitFor("provider-detected-list");
  expect(app.shows("provider-machine-bar")).toBe(false);
  expect(app.shows("provider-detected-claude")).toBe(true);
  expect(app.shows("provider-detected-codex")).toBe(true);
  expect(app.shows("provider-detected-antigravity")).toBe(true);

  const detectedBox = app.layout("provider-detected-list")!;
  const otherVendorBox = app.layout("provider-vendor-codebuddy")!;
  expect(detectedBox.y).toBeLessThan(otherVendorBox.y);

  const texts = app.texts();
  expect(texts.join(" ")).toContain("导入已选（3）");
  expect(texts.join(" ")).not.toContain("Cairn 服务器");
  expect(texts.join(" ")).not.toContain("全部 9 个服务商");
  expect(texts).not.toContain("已检测到");
  expect(texts).not.toContain("可用");
  expect(texts).not.toContain("3");

  await app.press("provider-detected-antigravity");
  await app.waitUntil(() => app.texts().join(" ").includes("导入已选（2）"));

  await app.press("provider-detected-toggle-all");
  await app.waitUntil(() => app.texts().join(" ").includes("导入已选（3）"));

  await app.press("provider-detected-toggle-all");
  await app.waitUntil(() => !app.enabled("provider-import-selected"));

  await app.press("provider-detected-claude");
  await app.press("provider-detected-codex");
  await app.waitUntil(() => app.texts().join(" ").includes("导入已选（2）"));

  await app.press("provider-import-selected");
  await app.waitUntil(() => !app.shows("provider-sheet"));

  expect(started.map((s) => s.url.split("/accounts/")[1]?.split("/login")[0]).sort()).toEqual(["claude", "codex"]);
  for (const call of started) {
    expect(call.body).toEqual({ mode: "import" });
  }
});

test("1 real machine logs in directly with zero popup menu and labels web OAuth cleanly without ghost server", async () => {
  const app = await openAddProvider([MACHINE_MBA], {
    "POST *machines/mba/accounts/codebuddy/login": { status: 202, body: { loginId: "L-cb" } },
    "GET *machines/mba/accounts/logins/L-cb": { status: 200, body: { state: "open-url", url: "https://cb.test" } },
    "POST *machines/server/accounts/xai/login": { status: 202, body: { loginId: "L-xai" } },
    "GET *machines/server/accounts/logins/L-xai": { status: 200, body: { state: "open-url", url: "https://xai.test" } },
  });

  await app.waitFor("provider-vendor-codebuddy");
  expect(app.shows("provider-machine-bar")).toBe(false);
  expect(app.shows("provider-vendor-web-badge-xai")).toBe(true);
  expect(app.texts().join(" ")).toContain("网页登录");
  expect(app.texts().join(" ")).not.toContain("Cairn 服务器");

  await app.press("provider-vendor-codebuddy");
  await app.waitFor("account-login-sheet");
  expect(app.shows("provider-sheet")).toBe(false);
  expect(app.requests().some((r) => r.method === "POST" && r.url.includes("/machines/mba/accounts/codebuddy/login"))).toBe(true);
  await app.press("account-login-sheet-cancel");
  await app.waitUntil(() => !app.shows("account-login-sheet"));

  await app.press("provider-add");
  await app.waitFor("provider-vendor-xai");
  await app.press("provider-vendor-xai");
  await app.waitFor("account-login-sheet");
  expect(app.requests().some((r) => r.method === "POST" && r.url.includes("/machines/server/accounts/xai/login"))).toBe(true);
  expect(app.texts().join(" ")).toContain("网页登录");
  expect(app.texts().join(" ")).not.toContain("Cairn 服务器");
});

test("2 real online machines show inline selector without ghost server and switch detected accounts per device", async () => {
  const app = await openAddProvider([MACHINE_MBA, MACHINE_MINI], {
    "POST *machines/mini/accounts/doubao/login": { status: 202, body: { loginId: "L-db" } },
    "GET *machines/mini/accounts/logins/L-db": { status: 200, body: { state: "open-url", url: "https://doubao.test" } },
  });

  await app.waitFor("provider-machine-bar");
  expect(app.shows("provider-machine-mba")).toBe(true);
  expect(app.shows("provider-machine-mini")).toBe(true);
  const multiText = app.texts().join(" ");
  expect(multiText).toContain("登录到设备");
  expect(multiText).toContain("目标设备：MacBook Air");
  expect(multiText).not.toContain("登录到执行机");
  expect(multiText).not.toContain("目标执行机");
  expect(multiText).not.toContain("Cairn 服务器");
  expect(multiText).toContain("ian@cairn.dev");

  await app.press("provider-machine-mini");
  await app.waitUntil(() => app.texts().join(" ").includes("work@cairn.dev"));
  expect(app.shows("provider-detected-antigravity")).toBe(false);
  expect(app.shows("provider-vendor-doubao")).toBe(true);

  await app.press("provider-vendor-doubao");
  await app.waitFor("account-login-sheet");
  expect(app.requests().some((r) => r.method === "POST" && r.url.includes("/machines/mini/accounts/doubao/login"))).toBe(true);
});

test("3-tab switching keeps sheet height strictly constant with zero hardcoded counts and capitalized vendor names", async () => {
  const app = await openAddProvider([MACHINE_MBA]);

  await app.waitFor("provider-choice-subscription");
  const subHeight = app.layout("provider-sheet")!.height;
  expect(subHeight).toBeGreaterThan(400);

  await app.press("provider-unavailable-toggle");
  await app.waitUntil(() => app.texts().includes("Cursor"));
  const unavailTexts = app.texts();
  expect(unavailTexts).toContain("Qwen");
  expect(unavailTexts).toContain("Kimi");
  expect(unavailTexts).toContain("Z.AI");
  expect(unavailTexts).toContain("Factory");
  expect(unavailTexts).not.toContain("cursor");
  expect(unavailTexts).not.toContain("z-ai");

  await app.press("provider-choice-api");
  await app.waitFor("provider-preset-search");
  const apiHeight = app.layout("provider-sheet")!.height;
  expect(apiHeight).toBe(subHeight);
  const apiText = app.texts().join(" ");
  expect(apiText).not.toMatch(/支持\s*\d+\s*个服务商预设/);
  expect(apiText).not.toMatch(/搜索\s*\d+\s*个服务商预设/);

  await app.press("provider-choice-ollama");
  await app.waitFor("provider-local-url");
  const localHeight = app.layout("provider-sheet")!.height;
  expect(localHeight).toBe(subHeight);
});
