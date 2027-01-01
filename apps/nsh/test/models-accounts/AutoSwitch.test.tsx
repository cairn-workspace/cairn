import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const account = (id: string, vendor: string) => ({ id, label: `${vendor} ${id}`, identity: `${id}@example.com` });

async function openModels(
  options: {
    automaticAccountSwitching?: boolean;
    accounts?: Record<string, { activeAccountId: string | null; accounts: ReturnType<typeof account>[]; routingMode?: "balanced" | "manual" }>;
    network?: Network;
  } = {},
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          teams: [
            {
              id: "team-demo",
              name: "Demo",
              ...(options.automaticAccountSwitching === undefined ? {} : { automaticAccountSwitching: options.automaticAccountSwitching }),
            },
          ],
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Office Mac mini",
              online: true,
              capabilities: {
                accounts: options.accounts ?? {
                  claude: { activeAccountId: "a", accounts: [account("a", "claude"), account("b", "claude")] },
                  codex: { activeAccountId: "c", accounts: [account("c", "codex")] },
                  cursor: { activeAccountId: "e", accounts: [account("e", "cursor")] },
                },
              },
            },
          ],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      ...options.network,
    },
  });
  await app.waitFor("cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  return app;
}

test("shows unified multi-account policy menu row with balanced default and no standalone toggle", async () => {
  const app = await openModels({ automaticAccountSwitching: true });
  await app.waitFor("multi-account-policy-menu");
  expect(app.shows("auto-switch-toggle")).toBe(false);
  const allText = app.texts().join(" ");
  expect(allText).toContain("多账号策略");
  expect(allText).toContain("智能切换");
  await app.screenshot("dist/nsh-screenshots/7786-01-policy-balanced.png").catch(() => undefined);
});

test("keeps policy row visible and disabled with hint when vendor has only 1 account", async () => {
  const app = await openModels({ automaticAccountSwitching: true });
  await app.press("source-codex");
  await app.waitFor("multi-account-policy-menu");
  const allText = app.texts().join(" ");
  expect(allText).toContain("多账号策略");
  expect(allText).toContain("再添加 1 个账号即可启用智能切换");
  await app.screenshot("dist/nsh-screenshots/7786-02-policy-single-account.png").catch(() => undefined);
});

test("keeps policy row visible and disabled with single-OS-login hint for cursor", async () => {
  const app = await openModels({ automaticAccountSwitching: true });
  await app.press("source-cursor");
  await app.waitFor("multi-account-policy-menu");
  const allText = app.texts().join(" ");
  expect(allText).toContain("多账号策略");
  expect(allText).toContain("该工具在当前系统仅支持单账号登录，无法在本机自动切换");
  await app.screenshot("dist/nsh-screenshots/7786-03-policy-single-os-login.png").catch(() => undefined);
});

test("offers smart switching and current account only, and shows the saved one from server state", async () => {
  const app = await openModels({
    automaticAccountSwitching: true,
    accounts: {
      claude: { activeAccountId: "a", accounts: [account("a", "claude"), account("b", "claude")], routingMode: "balanced" },
      codex: { activeAccountId: "c", accounts: [account("c", "codex"), account("d", "codex")], routingMode: "manual" },
    },
  });
  await app.waitFor("multi-account-policy-menu");
  expect(app.texts().join(" ")).toContain("智能切换");
  await app.press("multi-account-policy-menu");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["智能切换", "仅用当前账号"]);
  await app.keyboard.press("escape");
  await app.press("source-codex");
  await app.waitUntil(() => app.texts().join(" ").includes("仅用当前账号"));
});
