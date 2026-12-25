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

function workerBootstrap(options: {
  online?: boolean;
  accounts?: { id: string; label?: string; identity?: string }[];
  phase?: string;
} = {}) {
  const online = options.online ?? true;
  const accounts = options.accounts ?? [
    { id: "acc-1", label: "Work A", identity: "a@example.com" },
    { id: "acc-2", label: "Work B", identity: "b@example.com" },
  ];
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [
      {
        id: "t1",
        title: "Refactor worker",
        projectId: "p1",
        phase: options.phase ?? "running",
        oarSessionId: "sess-1",
        execution: { runtime: "claude", machineId: "m1" },
      },
    ],
    machines: [
      {
        id: "m1",
        name: "Studio Mac",
        online,
        capabilities: {
          accounts: {
            claude: {
              activeAccountId: accounts[0]?.id ?? null,
              canSignIn: true,
              accounts,
            },
          },
        },
      },
    ],
  };
}

function sent(app: Awaited<ReturnType<typeof open>>, method: string, path: string) {
  return app
    .requests()
    .filter((r) => r.method === method && r.url.includes(path))
    .map((r) => (r.body ? JSON.parse(r.body) : null));
}

async function openWorkerTask(
  bootstrap: ReturnType<typeof workerBootstrap>,
  extraNetwork: Record<string, { status: number; body: unknown }> = {},
) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/sess-1/records*": { status: 200, body: { records: [], summary: { subagentPaths: [] }, latestGlobalSeq: 0 } },
      "GET *oar/sessions/sess-1/model": {
        status: 200,
        body: { effective: { provider: "anthropic", modelId: "claude-sonnet-4-6" } },
      },
      "GET *oar/sessions/sess-1": {
        status: 200,
        body: {
          session: {
            id: "sess-1",
            runtime: "claude",
            status: "active",
            machineId: "m1",
            account: { vendor: "claude", accountId: "acc-1" },
          },
        },
      },
      ...extraNetwork,
    },
  });
  await app.waitFor("Refactor worker");
  await app.press("Refactor worker");
  await app.waitFor("task-thread-menu-btn");
  if (extraNetwork["GET *oar/sessions/sess-1"]?.body && (extraNetwork["GET *oar/sessions/sess-1"].body as { session?: { status?: string } }).session?.status === "rate_limited") {
    return app;
  }
  await app.press("task-thread-menu-btn");
  await app.chooseMenuItem("打开任务详情");
  await app.waitFor("task-account-trigger");
  return app;
}

test("switches account mid-task on the original machine and updates current account", async () => {
  const app = await openWorkerTask(workerBootstrap(), {
    "PUT *oar/sessions/sess-1/account": {
      status: 200,
      body: {
        ok: true,
        restarted: true,
        session: {
          id: "sess-1",
          runtime: "claude",
          status: "opening",
          machineId: "m1",
          account: { vendor: "claude", accountId: "acc-2" },
        },
      },
    },
  });

  await app.waitFor("Work A");
  await app.press("task-account-trigger");
  await app.waitFor("task-account-option-acc-2");
  await app.press("task-account-option-acc-2");

  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/account").length === 1);
  expect(sent(app, "PUT", "/api/oar/sessions/sess-1/account")[0]).toEqual({ accountId: "acc-2" });
  await app.waitFor("Work B");
});

test("shows available accounts in the rate-limit notice and switches on one click", async () => {
  const app = await openWorkerTask(workerBootstrap({ phase: "waiting" }), {
    "GET *oar/sessions/sess-1": {
      status: 200,
      body: {
        session: {
          id: "sess-1",
          runtime: "claude",
          status: "rate_limited",
          machineId: "m1",
          account: { vendor: "claude", accountId: "acc-1" },
        },
      },
    },
    "PUT *oar/sessions/sess-1/account": {
      status: 200,
      body: {
        ok: true,
        restarted: true,
        session: {
          id: "sess-1",
          runtime: "claude",
          status: "opening",
          machineId: "m1",
          account: { vendor: "claude", accountId: "acc-2" },
        },
      },
    },
  });

  await app.waitFor("task-account-limit-notice");
  await app.waitFor("task-account-limit-switch-acc-2");
  expect(app.shows("task-state")).toBe(false);
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "pr2-task-account-redesigned");
  await app.press("task-account-limit-switch-acc-2");

  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/account").length === 1);
  expect(sent(app, "PUT", "/api/oar/sessions/sess-1/account")[0]).toEqual({ accountId: "acc-2" });
  await app.waitUntil(() => !app.shows("task-account-limit-notice"));
});

test("explains when no other account exists on the machine and offers login on that machine", async () => {
  const app = await openWorkerTask(
    workerBootstrap({
      accounts: [{ id: "acc-1", label: "Work A", identity: "a@example.com" }],
    }),
    {
      "POST *machines/m1/accounts/claude/login": {
        status: 202,
        body: { loginId: "L-1" },
      },
      "GET *machines/m1/accounts/logins/L-1": {
        status: 200,
        body: { state: "open-url", url: "https://claude.ai/oauth" },
      },
    },
  );

  await app.press("task-account-trigger");
  await app.waitFor("task-account-empty");
  await app.waitFor("task-account-login-btn");
  await app.press("task-account-login-btn");

  await app.waitUntil(() => sent(app, "POST", "/api/teams/team-demo/machines/m1/accounts/claude/login").length === 1);
});

test("explains when the execution machine is offline and leaves the account unchanged", async () => {
  const app = await openWorkerTask(workerBootstrap({ online: false }));

  await app.press("task-account-trigger");
  await app.waitFor("task-account-offline");
  expect(sent(app, "PUT", "/api/oar/sessions/sess-1/account").length).toBe(0);
  await app.waitFor("Work A");
});

test("keeps the current account unchanged and reports an error when switching fails", async () => {
  const app = await openWorkerTask(workerBootstrap(), {
    "PUT *oar/sessions/sess-1/account": {
      status: 409,
      body: { error: "Runner is offline." },
    },
  });

  await app.press("task-account-trigger");
  await app.waitFor("task-account-option-acc-2");
  await app.press("task-account-option-acc-2");

  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/account").length === 1);
  await app.waitFor("切换账号失败：Runner is offline.");
  await app.waitFor("Work A");
});

