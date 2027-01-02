import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

function healthyAccount(id: string, label: string, identity: string, used5h: number, used7d: number) {
  return {
    id,
    label,
    identity,
    state: "signed-in",
    paused: false,
    usage: {
      updatedAt: NOW,
      windows: [
        { id: "gemini-5h", name: "gemini-5h", usedPercent: used5h, durationMs: 5 * HOUR, resetsAt: new Date(NOW + HOUR).toISOString() },
        { id: "gemini-weekly", name: "gemini-weekly", usedPercent: used7d, durationMs: 7 * DAY, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
      ],
    },
  };
}

function sent(app: Awaited<ReturnType<typeof open>>, method: string, path: string) {
  return app
    .requests()
    .filter((r) => r.method === method && r.url.includes(path))
    .map((r) => (r.body ? JSON.parse(r.body) : null));
}

test("visual acceptance: auto-switch hides manual switch button, clears stale epoch banners, explains unavailability, and audits controls", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";

  let t3ArmedAt: number | null = NOW + 30 * 60_000;
  let s4Switched = false;

  const bootstrap = () => ({
    teamId: "team-9046",
    teams: [{ id: "team-9046", name: "Cairn Lab", automaticAccountSwitching: true }],
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [
      {
        id: "t1",
        title: "任务一：自动换号进行中",
        projectId: "p1",
        phase: "building",
        oarSessionId: "sess-1",
        latestBuildId: "sess-1",
        execution: { runtime: "antigravity", machineId: "m1", modelId: "gemini-pro-orchestrator-neon" },
      },
      {
        id: "t2",
        title: "任务二：进入新轮次后清零",
        projectId: "p1",
        phase: "building",
        oarSessionId: "sess-2",
        latestBuildId: "sess-2",
        execution: { runtime: "antigravity", machineId: "m1", modelId: "gemini-pro-orchestrator-neon" },
      },
      {
        id: "t3",
        title: "任务三：其余账号均不可用",
        projectId: "p1",
        phase: "building",
        oarSessionId: "sess-3",
        latestBuildId: "sess-3",
        execution: { runtime: "antigravity", machineId: "m2", modelId: "gemini-pro-orchestrator-neon" },
        quotaWait: {
          kind: "quota",
          providerId: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          probeAt: NOW + 30 * 60_000,
          userResumeAt: t3ArmedAt,
        },
      },
      {
        id: "t4",
        title: "任务四：关闭自动换号可手切",
        projectId: "p1",
        phase: "building",
        oarSessionId: "sess-4",
        latestBuildId: "sess-4",
        execution: { runtime: "antigravity", machineId: "m1", modelId: "gemini-pro-orchestrator-neon" },
      },
    ],
    modelSources: {
      sources: [
        {
          runtime: "antigravity",
          provider: "antigravity",
          providerLabel: "Antigravity",
          installed: true,
          runnable: true,
          hostname: "mac-mini.tail-demo.example.com",
          machineId: "m1",
          models: [
            { id: "gemini-pro-orchestrator-neon", name: "Gemini Pro Neon", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
          ],
        },
      ],
    },
    machines: [
      {
        id: "m1",
        name: "Studio Mac",
        hostname: "mac-mini.tail-demo.example.com",
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "acct-1",
              canSignIn: true,
              accounts: [
                { id: "acct-1", label: "Work A", identity: "alpha@example.com", state: "limited", paused: false, limitedUntil: NOW + HOUR },
                healthyAccount("acct-2", "Work B", "beta@example.com", 20, 35),
              ],
            },
          },
        },
      },
      {
        id: "m2",
        name: "QA Mac mini",
        hostname: "qa-mini.tail-demo.example.com",
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: "acct-1",
              canSignIn: true,
              accounts: [
                { id: "acct-1", label: "Work A", identity: "alpha@example.com", state: "limited", paused: false, limitedUntil: NOW + HOUR },
                { id: "acct-2", label: "Work B", identity: "beta@example.com", state: "signed-in", paused: true },
                {
                  id: "acct-3",
                  label: "Work C",
                  identity: "gamma@example.com",
                  state: "signed-in",
                  paused: false,
                  groupHolds: { gemini: { cooldownUntil: NOW + HOUR } },
                },
              ],
            },
          },
        },
      },
    ],
  });

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: bootstrap() }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/sess-1/model": { status: 200, body: { effective: { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" } } },
      "GET *oar/sessions/sess-2/model": { status: 200, body: { effective: { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" } } },
      "GET *oar/sessions/sess-3/model": { status: 200, body: { effective: { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" } } },
      "GET *oar/sessions/sess-4/model": { status: 200, body: { effective: { provider: "antigravity", modelId: "gemini-pro-orchestrator-neon" } } },
      "GET *oar/sessions/sess-1/records*": {
        status: 200,
        body: {
          records: [
            {
              sessionId: "sess-1",
              runEpoch: 1,
              oarSeq: 0,
              globalSeq: 1,
              kind: "error",
              at: NOW - 1000,
              payload: { failure: "quota", reason: "Individual quota reached." },
            },
          ],
          summary: { subagentPaths: [] },
          latestGlobalSeq: 1,
        },
      },
      "GET *oar/sessions/sess-1": {
        status: 200,
        body: {
          session: {
            id: "sess-1",
            runtime: "antigravity",
            status: "active",
            runEpoch: 1,
            machineId: "m1",
            model: "gemini-pro-orchestrator-neon",
            switchingAccount: true,
            account: { vendor: "antigravity", accountId: "acct-1" },
          },
        },
      },
      "GET *oar/sessions/sess-2/records*": {
        status: 200,
        body: {
          records: [
            {
              sessionId: "sess-2",
              runEpoch: 1,
              oarSeq: 0,
              globalSeq: 1,
              kind: "error",
              at: NOW - 2000,
              payload: { failure: "quota", reason: "Individual quota reached." },
            },
          ],
          summary: { subagentPaths: [] },
          latestGlobalSeq: 1,
        },
      },
      "GET *oar/sessions/sess-2": {
        status: 200,
        body: {
          session: {
            id: "sess-2",
            runtime: "antigravity",
            status: "opening",
            runEpoch: 2,
            machineId: "m1",
            model: "gemini-pro-orchestrator-neon",
            account: { vendor: "antigravity", accountId: "acct-2" },
          },
        },
      },
      "GET *oar/sessions/sess-3/records*": {
        status: 200,
        body: { records: [], summary: { subagentPaths: [] }, latestGlobalSeq: 0 },
      },
      "GET *oar/sessions/sess-3": {
        status: 200,
        body: {
          session: {
            id: "sess-3",
            runtime: "antigravity",
            status: "rate_limited",
            runEpoch: 1,
            machineId: "m2",
            model: "gemini-pro-orchestrator-neon",
            account: { vendor: "antigravity", accountId: "acct-1" },
          },
        },
      },
      "POST *api/todos/t3/resume": (req: { body?: string | null }) => {
        const parsed = req.body ? (JSON.parse(req.body) as { resume?: boolean }) : {};
        t3ArmedAt = parsed.resume ? NOW + 30 * 60_000 : null;
        return { status: 200, body: { userResumeAt: t3ArmedAt } };
      },
      "GET *oar/sessions/sess-4/records*": {
        status: 200,
        body: {
          records: [
            {
              sessionId: "sess-4",
              runEpoch: 1,
              oarSeq: 0,
              globalSeq: 1,
              kind: "lifecycle",
              at: NOW - 500,
              payload: {
                event: "account_switch",
                state: "aborted",
                vendor: "antigravity",
                fromAccountId: "acct-1",
                automatic: true,
                reason: "setting-disabled",
              },
            },
          ],
          summary: { subagentPaths: [] },
          latestGlobalSeq: 1,
        },
      },
      "GET *oar/sessions/sess-4": () => ({
        status: 200,
        body: {
          session: {
            id: "sess-4",
            runtime: "antigravity",
            status: s4Switched ? "opening" : "rate_limited",
            runEpoch: s4Switched ? 2 : 1,
            machineId: "m1",
            model: "gemini-pro-orchestrator-neon",
            account: { vendor: "antigravity", accountId: s4Switched ? "acct-2" : "acct-1" },
          },
        },
      }),
      "PUT *oar/sessions/sess-4/account": () => {
        s4Switched = true;
        return {
          status: 200,
          body: {
            ok: true,
            restarted: true,
            session: {
              id: "sess-4",
              runtime: "antigravity",
              status: "opening",
              runEpoch: 2,
              machineId: "m1",
              model: "gemini-pro-orchestrator-neon",
              account: { vendor: "antigravity", accountId: "acct-2" },
            },
          },
        };
      },
    },
  });

  // Scenario 1: automatic switch in flight (expand right panel so every notice renders untruncated)
  await app.waitFor("任务一：自动换号进行中");
  await app.press("任务一：自动换号进行中");
  await app.waitFor("task-thread-menu-btn");
  await app.press("right-expand-btn");
  await new Promise((r) => setTimeout(r, 400));
  if (!isBeforeCapture) {
    expect(app.shows("task-limit-line")).toBe(false);
    expect(app.shows("task-account-limit-notice")).toBe(false);
    expect(app.shows("task-account-limit-switch-acct-2")).toBe(false);
    expect(app.shows("task-account-limit-switch-menu")).toBe(false);
    await app.waitFor("account-switch-notice");
    expect(app.texts().join(" ")).toContain("Work A 额度用完，正在换账号");
    const box = app.layout("account-switch-notice")!;
    expect(box.y).toBeGreaterThanOrEqual(40);
    expect(box.x + box.width).toBeLessThanOrEqual(1280);
  }
  await captureStep(app, "9046-01-switching-in-flight", { label: "自动换号进行中" });

  // Scenario 2: stale quota error in previous runEpoch stays hidden
  await app.press("任务二：进入新轮次后清零");
  await new Promise((r) => setTimeout(r, 450));
  if (!isBeforeCapture) {
    expect(app.shows("account-switch-notice")).toBe(false);
    expect(app.shows("task-account-limit-notice")).toBe(false);
    expect(app.shows("task-limit-line")).toBe(false);
  }
  await captureStep(app, "9046-02-next-epoch-clean", { label: "新轮次清零无残留条" });

  // Scenario 3: all other accounts paused or cooling down
  await app.press("任务三：其余账号均不可用");
  await app.waitFor("task-quota-resume-cancel");
  await new Promise((r) => setTimeout(r, 350));
  if (!isBeforeCapture) {
    expect(app.shows("account-switch-notice")).toBe(false);
    await app.waitFor("task-limit-line");
    expect(app.shows("task-account-limit-switch-acct-2")).toBe(false);
    expect(app.shows("task-account-limit-switch-acct-3")).toBe(false);
    expect(app.shows("task-account-limit-switch-menu")).toBe(false);
    expect(app.texts().join(" ")).toContain("其余账号已暂停或冷却中");
  }
  await captureStep(app, "9046-03-all-paused-or-cooling", { label: "其余账号已暂停或冷却中" });

  const beforeToggleSnap = captureLayoutSnapshot(app, {
    siblingTestIds: ["task-quota-resume-error-slot"],
  });
  await app.press("task-quota-resume-cancel");
  await app.waitFor("task-quota-resume-enable");
  const afterToggleSnap = captureLayoutSnapshot(app, {
    siblingTestIds: ["task-quota-resume-error-slot"],
  });
  if (!isBeforeCapture) {
    assertZeroLayoutShift(beforeToggleSnap, afterToggleSnap, 1);
    expect(sent(app, "POST", "/api/todos/t3/resume")).toContainEqual({ resume: false });
  }
  await app.press("task-quota-resume-enable");
  await app.waitFor("task-quota-resume-cancel");
  await new Promise((r) => setTimeout(r, 200));

  // Scenario 4: switch stopped (setting-disabled) shows reason and supports manual switch
  await app.press("任务四：关闭自动换号可手切");
  await app.waitFor("task-account-limit-switch-acct-2");
  await new Promise((r) => setTimeout(r, 350));
  if (!isBeforeCapture) {
    expect(app.shows("account-switch-notice")).toBe(false);
    expect(app.texts().join(" ")).toContain("已关闭自动换号");
  }
  await captureStep(app, "9046-04-switch-stopped-manual", { label: "关闭自动换号可手切" });

  await app.press("task-account-limit-model");
  await app.waitFor("task-limit-model-picker");
  await app.press("task-account-limit-model >> nth=0");
  await new Promise((r) => setTimeout(r, 200));

  await app.press("task-account-limit-switch-acct-2");
  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-4/account").length === 1);
  await app.waitUntil(() => !app.shows("task-account-limit-notice"));
  await captureStep(app, "9046-05-after-manual-switch", { label: "手动切号后提示消失" });
});
