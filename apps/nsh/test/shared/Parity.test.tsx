import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SCHEDULE = {
  id: "s1",
  projectId: null,
  todoId: null,
  chiefThreadId: "chief-1",
  kind: "cron",
  cron: "0 9 * * 1-5",
  prompt: "写今天的站会",
  enabled: true,
  at: null,
  tz: "Mars/Olympus",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  lastRunError: null,
  pausedReason: null,
  todo: null,
  thread: { title: "Coordinator", projectName: "Coordinator" },
};

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const start = (network: Network = {}, modules?: OpenOptions["modules"]) =>
  open("../../App.tsx", {
    modules,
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
          projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Studio",
              kind: "local",
              online: true,
              capabilities: { accounts: { codex: { accounts: [], detected: { identity: "me@x.dev" }, canSignIn: true } } },
            },
          ],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [
            { id: "sk1", name: "diagnosing-bugs", description: "很长的说明".repeat(30), origin: "local", enabled: true },
          ],
        },
      },
      "GET *api/schedules*": { status: 200, body: [SCHEDULE] },
      "POST *api/schedules": { status: 201, body: { ...SCHEDULE, id: "s2" } },
      "PATCH *api/schedules/s1": { status: 200, body: { ...SCHEDULE, enabled: false } },
      "POST *api/teams/team-demo/projects": { status: 201, body: { id: "p9", name: "新项目" } },
      "PATCH *api/projects/p9": { status: 200, body: {} },
      "GET *api/teams/team-demo/secrets": { status: 200, body: [{ id: "k1", name: "OLD_KEY", delivery: "plaintext", kind: "secret" }] },
      "POST *api/teams/team-demo/secrets": { status: 201, body: { id: "k2" } },
      "PATCH *api/teams/team-demo/secrets/k1": { status: 200, body: { id: "k1" } },
      "GET *api/remote/routes": { status: 200, body: {} },
      "GET *api/remote/devices": {
        status: 200,
        body: [
          { id: "d1", name: "MacBook", lastSeenAt: 1 },
          { id: "d2", name: "MacBook", lastSeenAt: 2 },
        ],
      },
      "POST *api/remote/pairing": { status: 201, body: { id: "g1", code: "PAIR-ME", expiresAt: Date.now() + 600000 } },
      "DELETE *api/remote/devices/*": { status: 200, body: {} },
      "GET *im/connections": { status: 200, body: { connections: [] } },
      "GET *im/pairing-requests": {
        status: 200,
        body: { requests: [{ id: "r1", platform: "slack", senderId: "U1", senderName: "Sam", status: "pending" }] },
      },
      "POST *im/pairing-requests/r1/approve": { status: 200, body: {} },
      "POST *im/slack": { status: 200, body: {} },
      "POST *im/wechat/login": { status: 200, body: { loginId: "l1", qr: "https://weixin.qq.com/x/abc", expiresAt: 1 } },
      "GET *im/wechat/login/l1": { status: 200, body: { status: "expired" } },
      "GET *global-instructions": { status: 200, body: { content: "先看测试", conflicts: [] } },
      "PUT *global-instructions": { status: 200, body: {} },
      "GET *machines/server/accounts": {
        status: 200,
        body: {
          accounts: {
            antigravity: {
              activeAccountId: "a1",
              accounts: [
                { id: "a1", identity: "one@x.dev", state: "signed-in" },
                { id: "a2", identity: "two@x.dev", state: "signed-in" },
              ],
            },
          },
        },
      },
      "PUT *machines/server/accounts/antigravity/active": { status: 200, body: { ok: true, runningSessions: [] } },
      "POST *machines/server/accounts/antigravity/login": { status: 202, body: { loginId: "L1" } },
      "GET *machines/server/accounts/logins/L1": {
        status: 200,
        body: { state: "enter-code", url: "https://accounts.google.com/o/oauth2" },
      },
      "POST *machines/server/accounts/logins/L1/code": { status: 200, body: { ok: true } },
      "POST *machines/server/accounts/logins/L1/cancel": { status: 200, body: { ok: true } },
      "POST *machines/m1/accounts/codex/login": { status: 202, body: { loginId: "L2" } },
      "GET *machines/m1/accounts/logins/L2": { status: 200, body: { state: "completed", accountId: "c1" } },
      "GET *machines/m1/accounts": { status: 200, body: { accounts: { codex: { accounts: [{ id: "c1" }] } } } },
      "GET *mcp-connectors": { status: 200, body: [] },
      "POST *mcp-connectors": { status: 201, body: { id: "c1" } },
      "POST *mcp-connectors/oauth/start": { status: 200, body: { authorizationUrl: "https://linear.app/authorize" } },
      ...network,
    },
  });

const SERVER_ACCOUNTS = "/api/teams/team-demo/machines/server/accounts";

const sent = (app: Awaited<ReturnType<typeof start>>, method: string, path: string) =>
  app
    .requests()
    .filter((r) => r.method === method && new URL(r.url).pathname === path)
    .map((r) => JSON.parse(String(r.body ?? "null")));

async function settings(app: Awaited<ReturnType<typeof start>>, section: string) {
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  if (!app.shows(`settings-nav-${section}`)) await app.press("settings-nav-advanced");
  await app.press(`settings-nav-${section}`);
}

test("a new project keeps the icon and the color picked for it", async () => {
  const app = await start();
  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  expect(app.enabled("create-project-sheet-confirm")).toBe(false);
  await app.type("project-name", "新项目");
  await app.press("project-icon-btn");
  await app.press("project-color-rose");
  await app.type("project-icon-search", "rocket");
  expect(app.shows("project-icon-folder")).toBe(false);
  await app.press("project-icon-rocket");
  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p9").length === 1);
  expect(sent(app, "PATCH", "/api/projects/p9")[0]).toEqual({ icon: "rocket", color: "rose" });
  expect(app.shows("create-project-sheet")).toBe(false);
});

test("an automation is created from a template, paused and listed in plain words", async () => {
  const app = await start();
  await settings(app, "automations");
  await app.waitFor("automation-row-s1");
  expect(app.texts().join(" ")).toContain("工作日 09:00（Mars/Olympus 时间） · Coordinator · 等待触发");
  await app.nativeEvent("automation-toggle-s1", "change", { checked: false });
  await app.waitUntil(() => sent(app, "PATCH", "/api/schedules/s1").length === 1);
  expect(sent(app, "PATCH", "/api/schedules/s1")[0]).toEqual({ enabled: false });
  await app.press("automation-template-main-red");
  await app.press("automation-day-6");
  await app.press("automation-sheet-confirm");
  await app.waitUntil(() => sent(app, "POST", "/api/schedules").length === 1);
  const body = sent(app, "POST", "/api/schedules")[0];
  expect(body.cron).toBe("30 8 * * 1,2,3,4,5,6");
  expect(body.chiefThreadId).toBe("chief-1");
  expect(body.prompt.length > 10).toBe(true);
  await app.waitUntil(() => !app.shows("automation-sheet"));
});

test("an automation from another time zone lists, keeps its zone when edited, and explains a failure", async () => {
  const app = await start({
    "PUT *api/schedules/s1": { status: 200, body: SCHEDULE },
    "GET *api/schedules*": {
      status: 200,
      body: [
        { ...SCHEDULE, id: "s1", lastRunError: "没有在线的电脑", lastRunStatus: "failed" },
        { ...SCHEDULE, id: "s2", kind: "once", cron: null, at: Date.now() + 86_400_000, prompt: "提醒我" },
      ],
    },
  });
  await settings(app, "automations");
  await app.waitFor("automation-row-s2");
  expect(app.shows("automations-load-error")).toBe(false);
  expect(app.texts().join(" ")).toContain("上次失败：没有在线的电脑");
  app.onDialog(() => "好");
  await app.press("automation-menu-s1");
  await app.chooseMenuItem("查看失败原因…");
  await app.wait(50);
  expect(JSON.stringify(app.dialogs())).toContain("没有在线的电脑");
  await app.press("text:写今天的站会");
  await app.clear("automation-prompt");
  await app.type("automation-prompt", "写今天的站会要点");
  await app.press("automation-sheet-confirm");
  await app.waitUntil(() => sent(app, "PUT", "/api/schedules/s1").length === 1);
  const body = sent(app, "PUT", "/api/schedules/s1")[0];
  expect([body.tz, body.cron]).toEqual(["Mars/Olympus", "0 9 * * 1-5"]);
});

test("the add button offers a form or a conversation, and a one-time run keeps its moment", async () => {
  const app = await start();
  await settings(app, "automations");
  await app.press("automation-new");
  await app.chooseMenuItem("手动创建");
  await app.type("automation-prompt", "提醒我开会");
  expect(app.shows("automation-next")).toBe(true);
  await app.press("automation-every-hours");
  await app.press("automation-step-up");
  await app.waitUntil(() => app.texts().join(" ").includes("每 2 小时"));
  expect(app.texts().join(" ")).toContain("小时");
  await app.press("automation-every-once");
  const at = Date.now() + 3 * 3_600_000;
  await app.nativeEvent("automation-at", "change", { value: at });
  expect(app.shows("automation-next")).toBe(false);
  expect(app.texts().join(" ").includes("下次运行")).toBe(false);
  await app.press("automation-sheet-confirm");
  await app.waitUntil(() => sent(app, "POST", "/api/schedules").length === 1);
  const body = sent(app, "POST", "/api/schedules")[0];
  expect(body.kind).toBe("once");
  expect(body.at).toBe(at);
  expect(body.cron).toBe(undefined);
  await app.press("automation-new");
  await app.chooseMenuItem("用 AI 创建");
  await app.waitUntil(() => !app.shows("settings-window"));
  await app.waitUntil(() => (app.value("composer-input") ?? "").includes("帮我创建一个自动化："));
});

test("adding an app opens its sign-in page, or connects at once when none is needed", async () => {
  const app = await start();
  await settings(app, "apps");
  await app.press("apps-search-open");
  await app.type("apps-search-input", "linear");
  await app.press("catalog-add-linear");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe("https://linear.app/authorize");
  expect(sent(app, "POST", "/api/teams/team-demo/mcp-connectors/oauth/start")[0]).toEqual({
    kind: "catalog",
    catalogId: "linear",
    slug: "linear",
  });
  await app.clear("apps-search-input");
  await app.type("apps-search-input", "context7");
  await app.press("catalog-add-context7");
  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/mcp-connectors").length === 1);
});

test("the header search starts as an icon, opens on press and closes on Escape", async () => {
  const app = await start();
  await settings(app, "skills");
  expect(app.shows("skills-search-input")).toBe(false);
  await app.press("skills-search-open");
  await app.type("skills-search-input", "没有这个");
  expect(app.texts().join(" ")).toContain("没有匹配的技能");
  await app.keyboard.press("escape");
  expect(app.shows("skills-search-input")).toBe(false);
  expect(app.shows("skill-row-sk1")).toBe(true);
  await app.press("skill-row-sk1");
  await app.waitFor("skill-detail-back");
  expect(app.shows("skill-reader")).toBe(true);
  await app.press("skill-detail-back");
  await app.waitFor("skill-row-sk1");
});

test("secrets are added and changed without the value ever being shown", async () => {
  const app = await start();
  await settings(app, "secrets");
  await app.press("secret-new");
  await app.type("secret-name", "my-key");
  expect(app.enabled("secret-sheet-confirm")).toBe(false);
  await app.type("secret-value", "hunter2");
  await app.press("secret-sheet-confirm");
  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/secrets").length === 1);
  expect(sent(app, "POST", "/api/teams/team-demo/secrets")[0]).toEqual({ name: "MY_KEY", value: "hunter2", delivery: "plaintext" });
  await app.press("secret-row-k1");
  await app.press("secret-change");
  await app.type("secret-new-value", "hunter3");
  await app.press("secret-value-sheet-confirm");
  await app.waitUntil(() => sent(app, "PATCH", "/api/teams/team-demo/secrets/k1").length === 1);
  expect(app.texts().join(" ").includes("hunter")).toBe(false);
});

test("a pairing code is issued, and a device paired twice is removed whole", async () => {
  const app = await start();
  await settings(app, "remote");
  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("PAIR-ME");
  await app.press("pairing-sheet-cancel");
  app.onDialog(() => "移除");
  await app.press("device-menu-d1");
  await app.chooseMenuItem("移除设备…");
  await app.waitUntil(() => app.requests().filter((r) => r.method === "DELETE").length === 2);
});

test("chat apps connect with tokens or a QR code, and a waiting sender can be let in", async () => {
  const app = await start();
  await settings(app, "im");
  await app.press("im-approve-r1");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/im/pairing-requests/r1/approve")));
  await app.press("im-connect-slack");
  await app.type("slack-app-token", "xapp-1");
  await app.type("slack-bot-token", "xoxb-1");
  await app.press("slack-sheet-confirm");
  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/im/slack").length === 1);
  await app.waitUntil(() => !app.shows("slack-sheet"));
  await app.press("im-connect-wechat");
  await app.waitFor("wechat-qr");
  await app.waitFor("二维码已过期，请换一个");
});

test("the global instructions open with what the server holds and save the edit", async () => {
  const app = await start();
  await settings(app, "skills");
  await app.press("instructions-edit");
  await app.waitFor("instructions-text");
  expect(app.value("instructions-text")).toBe("先看测试");
  await app.type("instructions-text", "，再动手");
  await app.press("instructions-sheet-confirm");
  await app.waitUntil(() => sent(app, "PUT", "/api/teams/team-demo/global-instructions").length === 1);
  expect(sent(app, "PUT", "/api/teams/team-demo/global-instructions")[0]).toEqual({ content: "先看测试，再动手" });
});

test("accounts are used, removed and added next to their models, server ones included", async () => {
  const app = await start();
  await settings(app, "models");
  await app.waitFor("source-antigravity");
  await app.press("source-antigravity");
  await app.waitFor("account-server-a2");
  await app.press("account-use-a2");
  await app.waitUntil(() => sent(app, "PUT", `${SERVER_ACCOUNTS}/antigravity/active`).length === 1);
  expect(sent(app, "PUT", `${SERVER_ACCOUNTS}/antigravity/active`)[0]).toEqual({ accountId: "a2" });

  await app.press("account-menu-a2");
  await app.chooseMenuItem("重新登录…");
  await app.waitUntil(() => sent(app, "POST", `${SERVER_ACCOUNTS}/antigravity/login`).length === 1);
  expect(sent(app, "POST", `${SERVER_ACCOUNTS}/antigravity/login`)[0]).toEqual({ accountId: "a2" });
  await app.press("account-login-sheet-cancel");

  await app.press("account-add");
  await app.chooseMenuItem("网页登录");
  await app.waitFor("account-login-code");
  expect(app.openedUrls()).toEqual(["https://accounts.google.com/o/oauth2", "https://accounts.google.com/o/oauth2"]);
  await app.press("account-login-sheet-cancel");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/logins/L1/cancel")));
});

test("the machine popover lists machines only", async () => {
  const app = await start();
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-option-m1");
  expect(app.shows("place-option-server")).toBe(false);
});

test("a login says what it is doing at every step and ends by showing the account", async () => {
  let polls = 0;
  let codeSent = false;
  const app = await start({
    "POST *machines/server/accounts/logins/L1/code": () => {
      codeSent = true;
      return { status: 200, body: { ok: true } };
    },
    "GET *machines/server/accounts/logins/L1": () => {
      if (codeSent) polls += 1;
      return polls < 2
        ? { status: 200, body: { state: "enter-code", url: "https://accounts.google.com/o/oauth2" } }
        : { status: 200, body: { state: "completed", accountId: "a1" } };
    },
  });
  await settings(app, "models");
  await app.press("source-antigravity");
  await app.waitFor("account-server-a1");
  await app.press("account-add");
  await app.chooseMenuItem("网页登录");
  await app.waitFor("account-login-code");
  await app.type("account-login-code", "4/abc");
  await app.press("account-login-sheet-confirm");
  await app.waitFor("正在核对代码…");
  expect(app.shows("spinner")).toBe(true);
  await app.waitFor("account-login-outcome");
  expect(app.shows("account-login-sheet")).toBe(true);
  expect(app.texts().join(" ")).toContain("重复登录：");
  expect(app.texts().join(" ")).toContain("one@x.dev");
  await app.press("account-login-sheet-confirm");
  await app.waitUntil(() => !app.shows("account-login-sheet"));
});

test("chat apps wait for the server before saying they are not connected", async () => {
  let meanwhile: { waiting: boolean; offersConnect: boolean; text: string } | undefined;
  const app = await start({
    "GET *im/connections": async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      meanwhile ??= {
        waiting: app.shows("正在读取聊天应用"),
        offersConnect: app.shows("im-connect-slack"),
        text: app.texts().join(" "),
      };
      return { status: 200, body: { connections: [] } };
    },
  });
  await settings(app, "im");
  await app.waitFor("im-connect-slack");
  expect(meanwhile?.waiting).toBe(true);
  expect(meanwhile?.offersConnect).toBe(false);
  expect(meanwhile?.text).not.toContain("未连接");
  expect(app.shows("正在读取聊天应用")).toBe(false);
});

test("a login found on a machine is imported in one press", async () => {
  const app = await start();
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.press("place-option-m1");
  await app.press("place-unmanaged-toggle");
  await app.press("account-import-codex");
  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/machines/m1/accounts/codex/login").length === 1);
  expect(sent(app, "POST", "/api/teams/team-demo/machines/m1/accounts/codex/login")[0]).toEqual({ mode: "import" });
  await app.waitFor("account-login-outcome");
  expect(app.texts().join(" ")).toContain("已添加");
});

const machine = (id: string, name: string, osPlatform: string, accounts: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: "local",
  online: true,
  capabilities: { osPlatform, computerName: name, accounts },
});

const catalogBody = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [],
  todos: [],
  machines: [
    machine("mini", "Office Mac mini", "darwin", {
      codex: {
        activeAccountId: "x1",
        canSignIn: true,
        accounts: [
          { id: "x1", identity: "me@x.dev", plan: "pro", state: "signed-in" },
          { id: "x2", identity: "Me@x.dev", plan: "pro", state: "signed-in" },
        ],
      },
    }),
    machine("box", "tw-box", "linux"),
  ],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
  providers: { providers: [{ id: "row1", providerId: "opencode-go", label: "OpenCode Go", baseUrl: "https://o.dev/v1" }] },
  modelSources: {
    sources: [
      { provider: "opencode-go", providerLabel: "OpenCode Go", runtime: "pi", runnable: true, models: [{ id: "g1", name: "Go One" }] },
      { provider: "codex", runtime: "codex", runnable: true, models: [{ id: "gpt-6", name: "GPT-6" }] },
      { provider: "opencode", runtime: "opencode", runnable: true, models: [{ id: "o1", name: "Open One" }] },
      { provider: "grok", runtime: "grok", runnable: false, models: [{ id: "grok-5", name: "Grok 5" }] },
      { provider: "fx", runtime: "fx", runnable: true, models: [] },
    ],
  },
  modelRouting: {
    connections: [
      { id: "row1", vendor: "openai", kind: "api-key", models: ["g1"], available: true },
      { id: "claude:mini", vendor: "anthropic", kind: "subscription", models: ["claude-opus-5-6"], available: true },
    ],
  },
};

const startCatalog = (network: Network = {}) =>
  start({ "GET *api/bootstrap": { status: 200, body: catalogBody }, ...network });

test("each provider is listed once, under the name it is used by, and only when it has something to use", async () => {
  const app = await startCatalog();
  await settings(app, "models");
  await app.waitFor("source-codex");
  for (const key of ["source-openai", "source-anthropic", "source-opencode-go", "source-grok", "source-fx"]) {
    expect(app.shows(key)).toBe(false);
  }
  expect(app.shows("source-claude")).toBe(true);
  expect(app.shows("现在用不了")).toBe(false);
  await app.press("source-opencode");
  const texts = app.texts().join(" ");
  for (const part of ["OpenCode · 1", "OpenCode Go · 1", "Open One", "Go One"]) expect(texts).toContain(part);
});

test("account rows show inline plan badges beside the machine icon with no duplicate-login warning banner", async () => {
  const app = await startCatalog();
  await settings(app, "models");
  await app.press("source-codex");
  await app.waitFor("account-plan-x1");
  expect(app.texts().join(" ")).not.toContain("重复登录，可以移除");
  expect(app.shows("device-mark-mac-mini")).toBe(true);
});

test("default model uses the unified picker without a separate effort row and keeps the split card height fixed", async () => {
  const app = await startCatalog();
  await settings(app, "models");
  await app.waitFor("route-model");
  expect(app.shows("route-effort")).toBe(false);
  const cardHeight = app.layout("models-split-card")!.height;
  expect(cardHeight).toBeGreaterThanOrEqual(460);
  await app.press("source-codex");
  expect(app.layout("models-split-card")!.height).toBe(cardHeight);
  expect(app.layout("route-model")!.width < 200).toBe(true);
});

test("a provider is added from the accounts page with the same three choices as the first run", async () => {
  const app = await startCatalog({
    "POST *api/teams/team-demo/providers": { status: 201, body: { id: "new" } },
    "POST *machines/mini/accounts/codex/login": { status: 202, body: { loginId: "L9" } },
    "GET *machines/mini/accounts/logins/L9": { status: 200, body: { state: "open-url" } },
  });
  await settings(app, "models");
  await app.press("provider-add");
  for (const id of ["subscription", "api", "ollama"]) expect(app.shows(`provider-choice-${id}`)).toBe(true);
  await app.press("provider-choice-api");
  await app.press("provider-preset-deepseek");
  expect(app.enabled("provider-api-save")).toBe(false);
  await app.type("provider-api-key", "sk-test");
  await app.press("provider-api-save");
  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/providers").length === 1);
  expect(sent(app, "POST", "/api/teams/team-demo/providers")[0].providerId).toBe("deepseek");
  await app.waitUntil(() => !app.shows("provider-sheet"));
  await app.press("provider-add");
  await app.press("provider-choice-subscription");
  await app.press("provider-vendor-codex");
  await app.waitFor("account-login-sheet");
  expect(app.shows("provider-sheet")).toBe(false);
});

test("a machine row fills the card edge to edge, with the picture of its own system", async () => {
  const app = await startCatalog();
  await settings(app, "machines");
  await app.waitFor("inspect-mini");
  const row = app.layout("inspect-mini")!;
  const mark = app.layout("device-mark-mac-mini")!;
  expect(mark.x - row.x >= 13).toBe(true);
  expect(app.layout("inspect-box")!.width).toBe(row.width);
  expect(app.shows("device-mark-linux")).toBe(true);
});

const firstRun = async (app: Awaited<ReturnType<typeof start>>) => {
  await settings(app, "general");
  await app.press("reopen-onboarding-btn");
};

test("permissions granted in System Settings show as soon as the window is back", async () => {
  let granted = false;
  const app = await start(
    {},
    {
      process: {
        run: () => ({ code: 0, stdout: JSON.stringify({ accessibility: true, screen_recording: granted }), stderr: "" }),
      },
    },
  );
  await firstRun(app);
  await app.press("onboard-next-btn");
  await app.press("onboard-next-btn");
  await app.waitFor("text:待授权");
  expect(app.shows("onboard-grant-accessibility")).toBe(false);
  expect(app.enabled("onboard-grant-screen")).toBe(true);
  await app.setLifecycle("background");
  granted = true;
  await app.setLifecycle("active");
  await app.waitFor("text:可以使用");
  expect(app.shows("onboard-grant-screen")).toBe(false);
});

test("without the driver installed, first run says so and asks for nothing", async () => {
  const app = await start({}, { process: { run: () => ({ code: 127, stdout: "", stderr: "command not found" }) } });
  await firstRun(app);
  await app.press("onboard-next-btn");
  await app.press("onboard-next-btn");
  await app.waitFor("text:未安装");
  expect(app.enabled("onboard-grant-screen")).toBe(false);
});

test("the first-run button keeps its size and entering says nothing", async () => {
  const app = await start();
  await firstRun(app);
  await app.waitFor("onboard-next-btn");
  const width = app.layout("onboard-next-btn")!.width;
  expect(app.shows("provider-choice-api")).toBe(true);
  await app.press("onboard-next-btn");
  await app.waitFor("onboard-back-btn");
  expect(app.layout("onboard-next-btn")!.width).toBe(width);
  await app.press("onboard-next-btn");
  await app.press("onboard-next-btn");
  await app.waitFor("onboarding-start-step");
  await app.press("onboard-next-btn");
  await app.waitUntil(() => !app.shows("onboarding-overlay"));
  expect(app.texts().some((t) => t.includes("已进入"))).toBe(false);
});
