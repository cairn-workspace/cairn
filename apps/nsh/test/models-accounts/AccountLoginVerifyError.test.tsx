import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { parseAccountLoginError } from "../../src/lib/account-login-error";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const VERIFY_URL =
  "https://accounts.google.com/v3/signin/continue?plt=AKgnsbu8ZLvmF4toY1ni9uUiP1Nts8GeHRzlgBw4yzxrbzUS5gufwDDKP4ECwDrRHeDep39EX0fni7-vUzgABbLxjSptVXkx2rszxCVvaylQNbHbC5Xnqot4Ick8tOi1UC07RvGEqoiz&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
const RAW_VERIFY_ERROR = `Google requires account verification before using Antigravity. Open ${VERIFY_URL} to verify your account, then try again.`;

test("parseAccountLoginError extracts verification URL cleanly without raw URL spam", () => {
  const parsed = parseAccountLoginError(RAW_VERIFY_ERROR);
  expect(parsed.kind).toBe("google-verify");
  expect(parsed.actionUrl).toBe(VERIFY_URL);
  expect(parsed.summary).not.toContain("https://accounts.google.com/");

  const generic = parseAccountLoginError("Something broke at https://example.com/help please check.");
  expect(generic.kind).toBe("generic");
  expect(generic.actionUrl).toBe("https://example.com/help");
  expect(generic.summary).not.toContain("https://example.com/help");

  const plain = parseAccountLoginError("Network unreachable");
  expect(plain.kind).toBe("generic");
  expect(plain.actionUrl).toBeNull();
  expect(plain.summary).toBe("Network unreachable");
});

test("AccountLoginSheet renders selectable error text, open button, and copy button on verification failure", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Mac",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                accounts: {
                  antigravity: { activeAccountId: null, accounts: [], canSignIn: true },
                },
              },
            },
          ],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *machines/m1/accounts/antigravity/login": {
        status: 200,
        body: { loginId: "login-verify-1" },
      },
      "GET *machines/m1/accounts/logins/login-verify-1": {
        status: 200,
        body: {
          loginId: "login-verify-1",
          vendor: "antigravity",
          state: "failed",
          error: RAW_VERIFY_ERROR,
        },
      },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-choice-subscription");
  await app.press("provider-choice-subscription");
  await app.waitFor("provider-vendor-antigravity");
  await app.press("provider-vendor-antigravity");
  await app.waitFor("account-login-sheet");
  await app.waitFor("account-login-verify-open");
  expect(app.shows("account-login-verify-copy")).toBe(true);
  expect(app.shows("account-login-verify-url")).toBe(true);
  const lineText = app.texts().find((item) => item.includes("Google")) ?? "";
  expect(lineText).not.toContain("AKgnsbu8ZLvmF4toY1ni9uUiP1Nts8");
  const sheet = app.layout("account-login-sheet");
  expect(sheet).not.toBeNull();
  expect(sheet!.height).toBeLessThanOrEqual(420);
  try {
    const picture = await app.screenshot("dist/nsh-screenshots/01-account-login-verify-error.png");
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
});
