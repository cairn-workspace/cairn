async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported") && !msg.includes("No such file") && !msg.includes("os error 2")) throw err;
  }
}

import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

function spare(id: string, label: string, identity: string, used5h: number, used7d: number) {
  return {
    id,
    label,
    identity,
    state: "signed-in",
    usage: {
      updatedAt: NOW,
      windows: [
        { id: "5h", name: "5h", usedPercent: used5h, durationMs: 5 * HOUR, resetsAt: new Date(NOW + HOUR).toISOString() },
        { id: "weekly", name: "weekly", usedPercent: used7d, durationMs: 7 * DAY, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
      ],
    },
  };
}

function workerBootstrap(options: { online?: boolean; accounts?: unknown[]; phase?: string; quotaWait?: unknown } = {}) {
  const accounts = (options.accounts ?? [
    { id: "acc-1", label: "Work A", identity: "a@example.com", state: "limited" },
    spare("acc-2", "Work B", "b@example.com", 18, 36),
  ]) as Array<{ id: string }>;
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
        ...(options.quotaWait !== undefined ? { quotaWait: options.quotaWait } : {}),
      },
    ],
    modelSources: {
      sources: [
        {
          runtime: "claude",
          provider: "anthropic",
          providerLabel: "Claude",
          installed: true,
          runnable: true,
          hostname: "Studio Mac",
          machineId: "m1",
          models: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "claude-opus-4-6", name: "Claude Opus 4.6", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" },
          ],
        },
      ],
    },
    machines: [
      {
        id: "m1",
        name: "Studio Mac",
        online: options.online ?? true,
        capabilities: {
          accounts: {
            claude: { activeAccountId: accounts[0]?.id ?? null, canSignIn: true, accounts },
          },
        },
      },
    ],
  };
}

function sent(app: Awaited<ReturnType<typeof open>>, method: string, path: string) {
  return app.requests().filter((r) => r.method === method && r.url.includes(path)).map((r) => (r.body ? JSON.parse(r.body) : null));
}

async function openWorkerTask(bootstrap: ReturnType<typeof workerBootstrap>, extraNetwork: Record<string, { status: number; body: unknown }> = {}) {
  const app = await open("../../App.tsx", {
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
      "GET *oar/sessions/sess-1/model": { status: 200, body: { effective: { provider: "anthropic", modelId: "claude-sonnet-4-6" } } },
      "GET *oar/sessions/sess-1": {
        status: 200,
        body: { session: { id: "sess-1", runtime: "claude", status: "active", machineId: "m1", account: { vendor: "claude", accountId: "acc-1" } } },
      },
      ...extraNetwork,
    },
  });
  await app.waitFor("Refactor worker");
  await app.press("Refactor worker");
  await app.waitFor("task-thread-menu-btn");
  if ((extraNetwork["GET *oar/sessions/sess-1"]?.body as { session?: { status?: string } } | undefined)?.session?.status === "rate_limited") {
    return app;
  }
  await app.press("task-thread-menu-btn");
  await app.waitFor("task-thread-plus-popover");
  await app.press("composer-action-open-details");
  return app;
}

const RATE_LIMITED_SESSION = {
  "GET *oar/sessions/sess-1": {
    status: 200,
    body: { session: { id: "sess-1", runtime: "claude", status: "rate_limited", machineId: "m1", account: { vendor: "claude", accountId: "acc-1" } } },
  },
};

test("does not render always-on top-bar TaskAccountPopover on active worker views", async () => {
  const app = await openWorkerTask(workerBootstrap());
  expect(app.shows("task-account-trigger")).toBe(false);
  expect(app.shows("task-account-popover")).toBe(false);
});

test("shows slim single-row limit bar with 1-click switch and clears quotaWait immediately", async () => {
  const app = await openWorkerTask(
    workerBootstrap({ phase: "waiting" }),
    {
      ...RATE_LIMITED_SESSION,
      "PUT *oar/sessions/sess-1/account": {
        status: 200,
        body: { ok: true, restarted: true, session: { id: "sess-1", runtime: "claude", status: "opening", machineId: "m1", account: { vendor: "claude", accountId: "acc-2" } } },
      },
    },
  );
  await app.waitFor("task-account-limit-notice");
  await app.waitFor("task-account-limit-switch-acc-2");
  expect(app.shows("task-state")).toBe(false);
  await new Promise((r) => setTimeout(r, 400));
  await maybeShoot(app, "01-slim-limit-bar-one-spare");
  await app.press("task-account-limit-switch-acc-2");
  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/account").length === 1);
  expect(sent(app, "PUT", "/api/oar/sessions/sess-1/account")[0]).toEqual({ accountId: "acc-2" });
  await app.waitUntil(() => !app.shows("task-account-limit-notice"));
});

test("shows account MenuButton for 2+ spares and opens macOS-style model picker with weekly quota", async () => {
  const app = await openWorkerTask(
    workerBootstrap({
      phase: "waiting",
      accounts: [
        { id: "acc-1", label: "Work A", identity: "a@example.com", state: "limited" },
        spare("acc-2", "Work B", "b@example.com", 18, 36),
        spare("acc-3", "Work C", "c@example.com", 8, 12),
      ],
    }),
    RATE_LIMITED_SESSION,
  );
  await app.waitFor("task-account-limit-notice");
  await app.waitFor("task-account-limit-switch-menu");
  await app.waitFor("task-account-limit-model");
  await new Promise((r) => setTimeout(r, 400));
  await maybeShoot(app, "02-slim-limit-bar-multi-spare");
  await app.press("task-account-limit-model");
  await app.waitFor("task-limit-model-picker");
  await app.waitFor("model-quota-badge-claude-sonnet-4-6");
  await new Promise((r) => setTimeout(r, 600));
  await maybeShoot(app, "03-model-picker-weekly-quota");
});

test("explains when automaticAccountSwitching is disabled while a healthy spare is available", async () => {
  const boot = {
    ...workerBootstrap({ phase: "waiting" }),
    teams: [{ id: "team-demo", name: "Cairn", automaticAccountSwitching: false }],
  };
  const app = await openWorkerTask(boot, {
    ...RATE_LIMITED_SESSION,
    "PUT *oar/sessions/sess-1/account": {
      status: 200,
      body: {
        ok: true,
        restarted: true,
        session: { id: "sess-1", runtime: "claude", status: "opening", runEpoch: 2, machineId: "m1", account: { vendor: "claude", accountId: "acc-2" } },
      },
    },
  });
  await app.waitFor("task-account-limit-notice");
  await app.waitFor("task-account-limit-switch-acc-2");
  expect(app.texts().join(" ")).toContain("已关闭自动换号");
  await app.press("task-account-limit-switch-acc-2");
  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/account").length === 1);
  await app.waitUntil(() => !app.shows("task-account-limit-notice"));
});

test("signed-in single-account CodeBuddy with a per-model hold hides sign-in button and names the limited model", async () => {
  const cbBoot = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [
      {
        id: "t-cb",
        title: "CodeBuddy single model limit",
        projectId: "p1",
        phase: "waiting",
        oarSessionId: "sess-cb",
        execution: { runtime: "codebuddy", modelId: "hy4.1-flash", machineId: "m1" },
      },
    ],
    modelSources: {
      sources: [
        {
          runtime: "codebuddy",
          provider: "codebuddy",
          providerLabel: "CodeBuddy",
          installed: true,
          runnable: true,
          hostname: "Studio Mac",
          machineId: "m1",
          models: [
            { id: "hy4.1-flash", name: "Hy4.1 flash", free: true, runnable: false },
            { id: "hy4", name: "Hy4", runnable: true },
          ],
        },
      ],
    },
    machines: [
      {
        id: "m1",
        name: "Studio Mac",
        online: true,
        capabilities: {
          accounts: {
            codebuddy: {
              activeAccountId: "acct-cb",
              canSignIn: true,
              accounts: [
                {
                  id: "acct-cb",
                  label: "xmon",
                  identity: "xmon",
                  state: "signed-in",
                  paused: false,
                  modelHolds: {
                    "hy4.1-flash": { limitedUntil: NOW + HOUR, heldAt: NOW },
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    localeSettings: { languages: ["zh-CN"] },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: cbBoot },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/sess-cb/records*": { status: 200, body: { records: [], summary: { subagentPaths: [] }, latestGlobalSeq: 0 } },
      "GET *oar/sessions/sess-cb/model": { status: 200, body: { effective: { provider: "codebuddy", modelId: "hy4.1-flash" } } },
      "GET *oar/sessions/sess-cb": {
        status: 200,
        body: { session: { id: "sess-cb", runtime: "codebuddy", status: "rate_limited", machineId: "m1", account: { vendor: "codebuddy", accountId: "acct-cb" } } },
      },
    },
  });
  await app.waitFor("CodeBuddy single model limit");
  await app.press("CodeBuddy single model limit");
  await app.waitFor("task-account-limit-notice");
  expect(app.shows("task-account-limit-login")).toBe(false);
  expect(app.texts().some((line) => line.includes("Hy4.1 flash"))).toBe(true);
});
