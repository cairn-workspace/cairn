import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const HELD = {
  id: "acct_first",
  label: "first@example.com",
  identity: "first@example.com",
  state: "signed-in",
  plan: "Google AI Ultra",
  hostLogin: true,
  usage: { windows: [{ id: "gemini-weekly", name: "gemini-weekly", durationMs: 604_800_000, usedPercent: 67 }] },
};
const ADDED = { id: "acct_second", label: "second@example.com", identity: "second@example.com", state: "signed-in", plan: "Google AI Pro" };
const QUOTA = {
  windows: [
    { id: "gemini-weekly", name: "gemini-weekly", durationMs: 604_800_000, usedPercent: 0 },
    { id: "gemini-5h", name: "gemini-5h", durationMs: 18_000_000, usedPercent: 0 },
  ],
};

async function signIn(stage: { now: "signed-in" | "listed" | "quota" }, colorScheme: "light" | "dark" = "light") {
  const accounts = () => [
    HELD,
    ...(stage.now === "signed-in" ? [] : [stage.now === "quota" ? { ...ADDED, usage: QUOTA } : ADDED]),
  ];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme,
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Mac",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                accounts: { antigravity: { activeAccountId: HELD.id, accounts: accounts(), canSignIn: true } },
              },
            },
          ],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "GET *machines/m1/accounts": () => ({
        status: 200,
        body: { accounts: { antigravity: { activeAccountId: HELD.id, accounts: accounts(), canSignIn: true } } },
      }),
      "POST *machines/m1/accounts/antigravity/login": { status: 200, body: { loginId: "L1" } },
      "GET *machines/m1/accounts/logins/L1": {
        status: 200,
        body: { state: "completed", accountId: ADDED.id, identity: ADDED.identity },
      },
    },
  });
  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("source-antigravity");
  await app.press("source-antigravity");
  await app.waitFor(`account-m1-${HELD.id}`);
  await app.press("account-add");
  await app.chooseMenuItem("Mac");
  await app.waitFor("account-login-sheet");
  await app.waitFor("account-login-outcome");
  return app;
}

test("an added account is named at once; its quota follows in the list", async () => {
  const stage: { now: "signed-in" | "listed" | "quota" } = { now: "signed-in" };
  const app = await signIn(stage);

  expect(app.texts()).toContain("second@example.com 已添加");
  expect(app.texts().join(" ")).not.toContain("正在读取套餐和额度");
  expect(app.shows("spinner")).toBe(false);
  await app.screenshot("dist/nsh-screenshots/account-added-1-sheet.png").catch(() => {});

  stage.now = "listed";
  await app.press("account-login-sheet-confirm");
  await app.waitUntil(() => !app.shows("account-login-sheet"));
  await app.waitFor(`account-m1-${ADDED.id}`);
  await app.waitFor(`account-quota-pending-${ADDED.id}`);
  expect(app.shows(`account-quota-pending-${HELD.id}`)).toBe(false);
  await app.screenshot("dist/nsh-screenshots/account-added-2-pending.png").catch(() => {});

  stage.now = "quota";
  await app.waitUntil(() => !app.shows(`account-quota-pending-${ADDED.id}`));
  expect(app.texts().filter((text) => text.includes("100%")).length).toBe(2);
  await app.screenshot("dist/nsh-screenshots/account-added-3-quota.png").catch(() => {});
});
