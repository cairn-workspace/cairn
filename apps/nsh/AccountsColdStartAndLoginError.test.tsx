import { expect, test } from "nsh/test";
import { parseAccountLoginFailure } from "./src/lib/account-login-error";
import { isModelsAccountsPending } from "./src/lib/async-list-state";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {}
}

test("isModelsAccountsPending stays loading until bootstrap and online machine account snapshots settle", () => {
  expect(
    isModelsAccountsPending({
      connectionState: "loading",
      hasBootstrap: false,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [],
    }),
  ).toBe(true);

  expect(
    isModelsAccountsPending({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "starting",
      machines: [],
    }),
  ).toBe(true);

  expect(
    isModelsAccountsPending({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [{ online: true, capabilities: {} }],
    }),
  ).toBe(true);

  expect(
    isModelsAccountsPending({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [{ online: true, capabilities: { accounts: { claude: { accounts: [], canSignIn: true } } } }],
    }),
  ).toBe(false);

  expect(
    isModelsAccountsPending({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [],
    }),
  ).toBe(false);
});

test("parseAccountLoginFailure extracts verification URL and bounds long errors", () => {
  const longError =
    "Account verification required before continuing sign-in. Please complete verification at https://accounts.google.com/signin/continue?token=abc123&continue=https://example.com/verify. " +
    "Additional diagnostic context ".repeat(14);
  const parsed = parseAccountLoginFailure(longError);
  expect(parsed.verificationRequired).toBe(true);
  expect(parsed.actionUrl).toBe(
    "https://accounts.google.com/signin/continue?token=abc123&continue=https://example.com/verify",
  );
  expect(parsed.summary.length).toBeLessThanOrEqual(220);
});

test("ModelsSection shows loading rows instead of false empty state while online machine accounts are still probing", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Work MacBook",
              kind: "local",
              online: true,
              capabilities: { osPlatform: "darwin" },
            },
          ],
          topModels: { models: [], updatedAt: 100 },
          modelSources: { sources: [] },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("models-loading-sources");
  expect(app.shows("models-empty-sources")).toBe(false);
  await maybeShoot(app, "models-cold-start-loading");
});

test("AccountLoginSheet renders concise selectable verification error with Open and Copy buttons", async () => {
  const verificationUrl = "https://accounts.google.com/signin/continue?token=verify-7171";
  const rawLongError =
    `Verification required to protect your account. Visit ${verificationUrl} to complete account verification before signing in again. ` +
    "Extra provider details for debugging ".repeat(10);

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Work MacBook",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                accounts: {
                  antigravity: {
                    activeAccountId: "a1",
                    canSignIn: true,
                    accounts: [
                      {
                        id: "a1",
                        label: "Work",
                        identity: "work@example.com",
                        state: "signed-in",
                        paused: false,
                      },
                    ],
                  },
                },
              },
            },
          ],
          topModels: { models: [], updatedAt: 100 },
          modelSources: {
            sources: [
              {
                provider: "antigravity",
                providerLabel: "Google",
                runnable: true,
                models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", thinkingLevels: ["medium"] }],
              },
            ],
          },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *machines/m1/accounts/antigravity/login": {
        status: 200,
        body: { loginId: "login-7171" },
      },
      "GET *machines/m1/accounts/logins/login-7171": {
        status: 200,
        body: {
          state: "failed",
          error: rawLongError,
        },
      },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("account-add");
  await app.press("account-add");
  await app.chooseMenuItem("Work MacBook");
  await app.waitFor("account-login-sheet");
  await app.waitFor("account-login-open");
  await app.waitFor("account-login-copy");
  await app.waitFor("account-login-error-url");
  expect(app.shows("account-login-open")).toBe(true);
  expect(app.shows("account-login-copy")).toBe(true);
  const lineText = app.texts().join(" ");
  expect(lineText).not.toContain("Extra provider details for debugging");
  await maybeShoot(app, "account-login-verification-error");
  await app.press("account-login-open");
  expect(app.openedUrls()).toContain(verificationUrl);
});
