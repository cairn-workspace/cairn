async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const EMAIL = "someone.with.a.long.name@example.com";

const bootstrap = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [
    {
      id: "m1",
      name: "MacBook Air",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Air",
        accounts: {
          antigravity: {
            activeAccountId: "a1",
            canSignIn: true,
            accounts: [
              {
                id: "a1",
                label: EMAIL,
                identity: EMAIL,
                state: "signed-in",
                hostLogin: true,
                plan: "Google AI Pro",
                usage: { windows: [{ name: "gemini-5h", durationMs: 18000000, usedPercent: 18 }], updatedAt: 1 },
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
      { provider: "antigravity", runtime: "antigravity", runnable: true, installed: true, machineId: "m1", hostname: "MacBook Air", models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }] },
    ],
  },
};

test("plan and login source sit below the account's e-mail, so they never cut it", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("account-m1-a1");
  const name = app.layout("account-name-a1")!;
  const plan = app.layout("account-plan-a1")!;
  expect(plan.y >= name.y + name.height).toBe(true);
  expect(app.texts()).toContain("Google AI Pro · 原有登录");
  await maybeShoot(app, "pr-7075-account-row");
});
