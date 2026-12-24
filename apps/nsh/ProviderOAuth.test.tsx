import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const SERVER_ACCOUNTS = "/api/teams/team-demo/machines/server/accounts";

const start = (network: Network = {}) =>
  open("./App.tsx", {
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
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *api/conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/schedules*": { status: 200, body: [] },
      "GET *api/remote/routes": { status: 200, body: {} },
      "GET *api/remote/devices": { status: 200, body: { devices: [] } },
      "GET *api/usage/daily*": { status: 200, body: { days: [] } },
      "GET *machines/server/accounts": {
        status: 200,
        body: {
          accounts: {
            codex: { accounts: [], canSignIn: true },
            xai: { accounts: [], canSignIn: true },
          },
        },
      },
      ...network,
    },
  });

const requestsTo = (app: Awaited<ReturnType<typeof start>>, method: string, path: string) =>
  app.requests().filter((r) => r.method === method && new URL(r.url).pathname === path);

async function openProviderApiPicker(app: Awaited<ReturnType<typeof start>>) {
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-choice-api");
  await app.press("provider-choice-api");
}

test("ChatGPT browser OAuth launches start URL and refreshes accounts and bootstrap on completion", async () => {
  let polls = 0;
  let signedIn = false;
  let bootstrapCalls = 0;
  const app = await start({
    "GET *api/bootstrap": () => {
      bootstrapCalls += 1;
      return {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          providers: { providers: signedIn ? [{ id: "p-codex", providerId: "openai-codex", label: "ChatGPT" }] : [] },
          models: { groups: [] },
        },
      };
    },
    "GET *machines/server/accounts": () => ({
      status: 200,
      body: {
        accounts: {
          codex: {
            accounts: signedIn ? [{ id: "acct-codex-1", identity: "dev@openai.test", plan: "Plus", state: "signed-in" }] : [],
            canSignIn: true,
          },
          xai: { accounts: [], canSignIn: true },
        },
      },
    }),
    "POST *machines/server/accounts/codex/login": { status: 202, body: { loginId: "L-codex" } },
    "GET *machines/server/accounts/logins/L-codex": () => {
      polls += 1;
      if (polls === 1) {
        return {
          status: 200,
          body: {
            state: "open-url",
            url: "https://auth.openai.com/oauth/authorize?state=codex1",
            userCode: "CDX-4242",
          },
        };
      }
      signedIn = true;
      return { status: 200, body: { state: "completed", accountId: "acct-codex-1" } };
    },
  });

  await openProviderApiPicker(app);
  await app.press("provider-preset-openai-codex");
  expect(app.shows("provider-oauth-signin")).toBe(true);
  expect(app.shows("provider-api-key")).toBe(false);

  const bootstrapBefore = bootstrapCalls;
  await app.press("provider-oauth-signin");
  await app.waitFor("account-login-sheet");
  expect(app.shows("provider-sheet")).toBe(false);
  expect(requestsTo(app, "POST", `${SERVER_ACCOUNTS}/codex/login`).length).toBe(1);

  await app.waitFor("account-login-outcome");
  expect(app.openedUrls()).toEqual(["https://auth.openai.com/oauth/authorize?state=codex1"]);
  expect(app.texts().join(" ")).toContain("dev@openai.test");
  expect(bootstrapCalls).toBeGreaterThan(bootstrapBefore);
});

test("xAI browser OAuth sits alongside API key entry, launches URL, and refreshes on completion", async () => {
  let polls = 0;
  let signedIn = false;
  let bootstrapCalls = 0;
  const app = await start({
    "GET *api/bootstrap": () => {
      bootstrapCalls += 1;
      return {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      };
    },
    "GET *machines/server/accounts": () => ({
      status: 200,
      body: {
        accounts: {
          codex: { accounts: [], canSignIn: true },
          xai: {
            accounts: signedIn ? [{ id: "acct-xai-1", identity: "grok@x.test", plan: "SuperGrok", state: "signed-in" }] : [],
            canSignIn: true,
          },
        },
      },
    }),
    "POST *machines/server/accounts/xai/login": { status: 202, body: { loginId: "L-xai" } },
    "GET *machines/server/accounts/logins/L-xai": () => {
      polls += 1;
      if (polls === 1) {
        return {
          status: 200,
          body: {
            state: "open-url",
            url: "https://accounts.x.ai/device?code=XAI-99",
            userCode: "XAI-99",
          },
        };
      }
      signedIn = true;
      return { status: 200, body: { state: "completed", accountId: "acct-xai-1" } };
    },
  });

  await openProviderApiPicker(app);
  await app.press("provider-preset-xai");
  expect(app.shows("provider-api-key")).toBe(true);
  expect(app.shows("provider-oauth-signin")).toBe(true);

  const bootstrapBefore = bootstrapCalls;
  await app.press("provider-oauth-signin");
  await app.waitFor("account-login-sheet");
  expect(requestsTo(app, "POST", `${SERVER_ACCOUNTS}/xai/login`).length).toBe(1);

  await app.waitFor("account-login-outcome");
  expect(app.openedUrls()).toEqual(["https://accounts.x.ai/device?code=XAI-99"]);
  expect(app.texts().join(" ")).toContain("grok@x.test");
  expect(bootstrapCalls).toBeGreaterThan(bootstrapBefore);
});

test("provider OAuth surfaces start errors and poll errors clearly", async () => {
  let startAttempts = 0;
  const app = await start({
    "POST *machines/server/accounts/xai/login": () => {
      startAttempts += 1;
      if (startAttempts === 1) {
        return { status: 500, body: { error: "xAI OAuth endpoint unavailable" } };
      }
      return { status: 202, body: { loginId: "L-xai-err" } };
    },
    "GET *machines/server/accounts/logins/L-xai-err": {
      status: 502,
      body: { error: "Upstream OAuth poll failed" },
    },
  });

  await openProviderApiPicker(app);
  await app.press("provider-preset-xai");
  await app.press("provider-oauth-signin");
  await app.waitFor("account-login-sheet");
  await app.waitUntil(() => app.texts().join(" ").includes("xAI OAuth endpoint unavailable"));
  expect(app.enabled("account-login-sheet-confirm")).toBe(true);

  await app.press("account-login-sheet-confirm");
  await app.waitUntil(() => app.texts().join(" ").includes("Upstream OAuth poll failed"));
  expect(app.shows("account-login-sheet")).toBe(true);
  expect(app.enabled("account-login-sheet-confirm")).toBe(true);
});

test("OpenAI preset offers ChatGPT browser OAuth alongside API key while non-OAuth presets stay API-key only", async () => {
  const app = await start({
    "POST *machines/server/accounts/codex/login": { status: 202, body: { loginId: "L-codex-fail" } },
    "GET *machines/server/accounts/logins/L-codex-fail": {
      status: 200,
      body: { state: "failed", error: "Authorization denied by provider" },
    },
  });

  await openProviderApiPicker(app);
  expect(app.shows("provider-oauth-signin")).toBe(false);
  await app.press("provider-preset-openai");
  expect(app.shows("provider-api-key")).toBe(true);
  expect(app.shows("provider-oauth-signin")).toBe(true);

  await app.press("provider-oauth-signin");
  await app.waitFor("account-login-sheet");
  await app.waitUntil(() => app.texts().join(" ").includes("Authorization denied by provider"));
  expect(app.enabled("account-login-sheet-confirm")).toBe(true);
});
