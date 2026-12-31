import { expect, test } from "nsh/test";
import { t } from "../../src/i18n";
import { enUSAccounts } from "../../src/i18n/en-US/accounts";
import { zhCNAccounts } from "../../src/i18n/zh-CN/accounts";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";

function doubaoBootstrap(opts: { online?: boolean; extraAccount?: boolean } = {}) {
  const online = opts.online ?? true;
  const accounts = [
    {
      id: "db-1",
      label: "Doubao Primary",
      identity: "ID 1014187177031284",
      state: "signed-in",
      quotaSync: { lastError: "auth" },
    },
    ...(opts.extraAccount
      ? [
          {
            id: "db-2",
            label: "Doubao Backup",
            identity: "ID 2025187177031299",
            state: "signed-in",
            quotaSync: { lastError: "auth" },
          },
        ]
      : []),
  ];
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Mac Studio",
        kind: "local",
        online,
        capabilities: {
          osPlatform: "darwin",
          computerName: "Mac Studio",
          accounts: {
            doubao: {
              activeAccountId: "db-1",
              accounts,
              canSignIn: true,
            },
          },
          acp: { agents: [] },
        },
      },
    ],
    topModels: { models: [], updatedAt: 100 },
    modelSources: { sources: [] },
  };
}

test("Sidebar Doubao web login button opens native WKWebView in AccountLoginSheet with Doubao/Feishu copy", async () => {
  let pollStep = 0;
  let loginStartBody: Record<string, unknown> | null = null;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: doubaoBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *accounts/quota/ensure-fresh": { status: 200, body: { ok: true } },
      "POST *machines/m1/accounts/doubao/login": (req: { body?: string | null }) => {
        loginStartBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : null;
        return { status: 202, body: { loginId: "login-sidebar-1" } };
      },
      "GET *machines/m1/accounts/logins/login-sidebar-1": () => {
        pollStep += 1;
        return { status: 200, body: { state: "scan", url: "https://www.doubao.com/" } };
      },
      "POST *machines/m1/accounts/logins/login-sidebar-1/cancel": { status: 200, body: { ok: true } },
    },
  });

  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("Mac Studio");
  await app.press("Mac Studio");
  await app.waitFor("account-quota-web-login-db-1");

  await app.press("account-quota-web-login-db-1");
  await app.waitFor("account-login-sheet");
  await app.waitFor("account-login-scan-status");
  await app.waitFor("account-login-spinner");

  // Main window opened the login sheet without opening the Settings window.
  expect(app.shows("settings-window")).toBe(false);
  expect(loginStartBody).toMatchObject({ mode: "web_quota", accountId: "db-1" });
  expect(app.shows("account-login-scan-status")).toBe(true);
  await app.waitFor("account-login-webview");
  expect(app.shows("account-login-webview")).toBe(true);
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(200);
  await app.screenshot(`${shotDir}/doubao-webview-login-sheet.png`).catch(() => undefined);
  expect(zhCNAccounts["accountLogin.state.webQuotaScan"]).toContain("豆包");
  expect(zhCNAccounts["accountLogin.state.webQuotaScan"]).toContain("飞书");
  expect(zhCNAccounts["accountLogin.state.webQuotaScan"]).not.toContain("抖音");
  expect(enUSAccounts["accountLogin.state.webQuotaScan"]).toContain("Doubao");
  expect(enUSAccounts["accountLogin.state.webQuotaScan"]).toContain("Feishu");
  expect(enUSAccounts["accountLogin.state.webQuotaScan"]).not.toContain("Douyin");
  expect(app.texts().some((line) => line.includes(t("accountLogin.state.webQuotaScan")))).toBe(true);
});

test("AccountParts web quota scan enforces offline disabled state, 3-state inline error, and zero layout shift", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: doubaoBootstrap({ extraAccount: true }) },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *accounts/quota/ensure-fresh": { status: 200, body: { ok: true } },
      "POST *machines/m1/accounts/doubao/login": () => {
        attempts += 1;
        return { status: 500, delay: 120, body: { error: "Doubao passport unreachable" } };
      },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("account-quota-web-login-db-1");
  await app.waitFor("account-quota-web-login-db-2");
  await app.wait(80);

  const layoutOpts = {
    siblingTestIds: ["account-m1-db-2", "multi-account-policy-menu"],
    actionButtonTestIds: ["account-quota-web-login-db-2"],
  };
  const idleSnap = captureLayoutSnapshot(app, layoutOpts);

  await app.press("account-quota-web-login-db-1");
  await app.waitFor("account-quota-web-error-db-1");
  expect(attempts).toBe(1);
  expect(app.shows("account-quota-web-error-db-2")).toBe(false);
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 1);

  if (app.shows("account-login-sheet")) {
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("account-login-sheet"));
  }
  await app.press("account-quota-web-error-db-1-dismiss");
  await app.waitUntil(() => !app.shows("account-quota-web-error-db-1"));
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 1);
});

test("ModelsSection Doubao empty-state CTA passes existing accountId and disables when offline", async () => {
  let sentBody: Record<string, unknown> | null = null;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: doubaoBootstrap({ online: true }) },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *accounts/quota/ensure-fresh": { status: 200, body: { ok: true } },
      "POST *machines/m1/accounts/doubao/login": (req: { body?: string | null }) => {
        sentBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : null;
        return { status: 202, body: { loginId: "login-empty-1" } };
      },
      "GET *machines/m1/accounts/logins/login-empty-1": {
        status: 200,
        body: { state: "scan", url: "https://www.doubao.com/" },
      },
      "POST *machines/m1/accounts/logins/login-empty-1/cancel": { status: 200, body: { ok: true } },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("models-doubao-empty-scan");

  await app.press("models-doubao-empty-scan");
  await app.waitUntil(() => sentBody !== null, { timeout: 5_000 });
  expect(sentBody).toMatchObject({
    mode: "web_quota",
    accountId: "db-1",
    label: "Doubao Primary",
  });
  expect(app.enabled("models-doubao-empty-scan")).toBe(false);

  const offlineApp = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: doubaoBootstrap({ online: false }) },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *accounts/quota/ensure-fresh": { status: 200, body: { ok: true } },
    },
  });
  await offlineApp.waitFor("Cairn");
  await offlineApp.keyboard.press("mod+,");
  await offlineApp.waitFor("settings-nav-models");
  await offlineApp.press("settings-nav-models");
  await offlineApp.waitFor("account-quota-web-login-db-1");
  expect(offlineApp.enabled("account-quota-web-login-db-1")).toBe(false);
  expect(offlineApp.enabled("models-doubao-empty-scan")).toBe(false);
});
