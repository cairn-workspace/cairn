import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

function doubaoBootstrap(machineCapabilities: Record<string, unknown>) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Ian's MacBook Air",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          computerName: "Ian's MacBook Air",
          ...machineCapabilities,
        },
      },
    ],
    topModels: { models: [], updatedAt: 100 },
    modelSources: { sources: [] },
  };
}

async function openDoubaoModels(
  machineCapabilities: Record<string, unknown>,
  extraNetwork: Record<
    string,
    { status: number; body: unknown } | ((req: { body?: string | null }) => { status: number; body: unknown })
  > = {},
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: doubaoBootstrap(machineCapabilities) },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *accounts/quota/ensure-fresh": { status: 200, body: { ok: true } },
      ...extraNetwork,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  return app;
}

test("renders truthful CLI/ACP probe timeout error and retries probe when Doubao ACP initialize times out", async () => {
  let refreshCalls = 0;
  let resolveRefresh!: () => void;
  const refreshed = new Promise<void>((resolve) => {
    resolveRefresh = resolve;
  });
  const app = await openDoubaoModels(
    {
      accounts: {
        doubao: {
          activeAccountId: "1014187177031284",
          accounts: [{ id: "1014187177031284", identity: "ID 1014187177031284", state: "signed-in" }],
          canSignIn: true,
        },
      },
      runtimes: [{ runtime: "doubao", installState: "installed", version: "2.42.1", authState: "logged_in" }],
      acp: {
        agents: [
          {
            id: "doubao",
            name: "Doubao",
            status: "unavailable",
            authState: "logged_in",
            error: "the ACP agent did not answer initialize within 15000ms",
            models: [],
          },
        ],
      },
    },
    {
      "POST *account-logins/refresh": () => {
        refreshCalls += 1;
        resolveRefresh();
        return { status: 200, body: { asked: 1 } };
      },
    },
  );
  await app.waitFor("models-doubao-probe-error");
  expect(app.shows("models-doubao-empty-scan")).toBe(false);
  expect(app.shows("models-doubao-retry-probe")).toBe(true);
  expect(app.texts().join(" ")).toContain("the ACP agent did not answer initialize within 15000ms");
  await app.screenshot("dist/nsh-screenshots/01-doubao-probe-timeout-error.png").catch(() => undefined);

  await app.press("models-doubao-retry-probe");
  await refreshed;
  expect(refreshCalls).toBe(1);
});

test("renders web quota scan CTA when Doubao has no probe error and web quota session is missing", async () => {
  const app = await openDoubaoModels({
    accounts: {
      doubao: {
        activeAccountId: "1014187177031284",
        accounts: [{ id: "1014187177031284", identity: "ID 1014187177031284", state: "signed-in" }],
        canSignIn: true,
      },
    },
    acp: { agents: [] },
  });
  await app.waitFor("models-doubao-empty-scan");
  expect(app.shows("models-doubao-probe-error")).toBe(false);
  await app.screenshot("dist/nsh-screenshots/02-doubao-missing-web-quota.png").catch(() => undefined);
});

test("renders generic empty offers line when Doubao web quota is synced and no probe error exists", async () => {
  const app = await openDoubaoModels({
    accounts: {
      doubao: {
        activeAccountId: "1014187177031284",
        accounts: [
          {
            id: "1014187177031284",
            identity: "ID 1014187177031284",
            state: "signed-in",
            usage: {
              windows: [{ id: "five_hour", usedPercent: 20, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
            },
          },
        ],
        canSignIn: true,
      },
    },
    acp: { agents: [] },
  });
  await app.waitFor("models-empty-offers");
  expect(app.shows("models-doubao-probe-error")).toBe(false);
  expect(app.shows("models-doubao-empty-scan")).toBe(false);
});
