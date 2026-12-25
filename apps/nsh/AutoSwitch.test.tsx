import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const account = (id: string, vendor: string) => ({ id, label: `${vendor} ${id}`, identity: `${id}@example.com` });

async function openModels(automaticAccountSwitching: boolean | undefined, network: Network = {}) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 900,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          teams: [{ id: "team-demo", name: "Demo", ...(automaticAccountSwitching === undefined ? {} : { automaticAccountSwitching }) }],
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Office Mac mini",
              online: true,
              accounts: {
                claude: { activeAccountId: "a", accounts: [account("a", "claude"), account("b", "claude")] },
                codex: { activeAccountId: "c", accounts: [account("c", "codex"), account("d", "codex")] },
              },
            },
          ],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      ...network,
    },
  });
  await app.waitFor("cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  return app;
}

type App = Awaited<ReturnType<typeof openModels>>;
const flip = (app: App, checked: boolean) => app.nativeEvent("auto-switch-toggle", "change", { checked });
const patches = (app: App) =>
  app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/teams/team-demo")).map((r) => JSON.parse(r.body ?? "{}"));

test("turning it on asks first, cancelling saves nothing, confirming saves the team setting", async () => {
  const app = await openModels(false, {
    "PATCH *api/teams/team-demo": { status: 200, body: { id: "team-demo", automaticAccountSwitching: true } },
  });
  await app.waitFor("auto-switch-toggle");
  await flip(app, true);
  await app.waitFor("auto-switch-confirm-sheet");
  await app.press("auto-switch-cancel");
  await app.waitUntil(() => !app.shows("auto-switch-confirm-sheet"));
  expect(patches(app)).toEqual([]);

  await flip(app, true);
  await app.waitFor("auto-switch-confirm");
  await app.press("auto-switch-confirm");
  await app.waitUntil(() => patches(app).length === 1);
  expect(patches(app)).toEqual([{ automaticAccountSwitching: true }]);
});

test("turning it off saves straight away", async () => {
  const app = await openModels(true, {
    "PATCH *api/teams/team-demo": { status: 200, body: { id: "team-demo", automaticAccountSwitching: false } },
  });
  await app.waitFor("auto-switch-toggle");
  await flip(app, false);
  await app.waitUntil(() => patches(app).length === 1);
  expect(patches(app)).toEqual([{ automaticAccountSwitching: false }]);
  expect(app.shows("auto-switch-confirm-sheet")).toBe(false);
});

test("a failed save puts the setting back and says so", async () => {
  const app = await openModels(true, { "PATCH *api/teams/team-demo": { status: 500, body: { error: "boom" }, delay: 50 } });
  await app.waitFor("auto-switch-toggle");
  await flip(app, false);
  await app.waitUntil(() => app.texts().some((t) => t.includes("自动切换没有保存")));
  await flip(app, false);
  await app.waitUntil(() => patches(app).length === 2);
});

test("a server without the setting shows no switch, and there is only one for all vendors", async () => {
  const old = await openModels(undefined);
  expect(old.shows("auto-switch-toggle")).toBe(false);
  const app = await openModels(false);
  await app.waitFor("auto-switch-toggle");
  expect(app.shows("autoswitch-toggle-claude")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("立即切换");
});
