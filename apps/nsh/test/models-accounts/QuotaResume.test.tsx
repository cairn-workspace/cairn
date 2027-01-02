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
import type { CairnTodo } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { quotaResumeArmed, quotaResumeTime, taskStanding } from "../../src/lib/task-standing";
import { open } from "../open-app";

const PROBE_AT = Date.now() + 30 * 60_000;

function quotaPausedBootstrap(userResumeAt: number | null) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [
      {
        id: "t1",
        title: "Implement quota resume",
        projectId: "p1",
        phase: "building",
        section: "working",
        oarSessionId: "sess-1",
        latestBuildId: "sess-1",
        execution: { runtime: "claude", machineId: "m1", modelId: "claude-sonnet-4-6" },
        quotaWait: {
          kind: "quota" as const,
          providerId: "claude",
          modelId: "claude-sonnet-4-6",
          probeAt: PROBE_AT,
          userResumeAt,
        },
      },
    ],
    machines: [
      {
        id: "m1",
        name: "Studio Mac",
        online: true,
        capabilities: {},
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

test("taskStanding includes recovery time and distinguishes armed vs disarmed quota waits", () => {
  const armedTodo = {
    id: "t-armed",
    title: "Armed task",
    phase: "building",
    quotaWait: { kind: "quota", providerId: "claude", probeAt: PROBE_AT, userResumeAt: PROBE_AT },
  } as CairnTodo;
  const disarmedTodo = {
    id: "t-disarmed",
    title: "Disarmed task",
    phase: "building",
    quotaWait: { kind: "quota", providerId: "claude", probeAt: PROBE_AT, userResumeAt: null },
  } as CairnTodo;

  expect(quotaResumeArmed(armedTodo)).toBe(true);
  expect(quotaResumeArmed(disarmedTodo)).toBe(false);
  expect(quotaResumeTime(armedTodo).length).toBeGreaterThan(0);
  expect(quotaResumeTime(armedTodo)).toMatch(/今天|明天|周[日一二三四五六]|Today|Tomorrow/);
  expect(quotaResumeTime(armedTodo)).toMatch(/还有|left/);
  expect(taskStanding(armedTodo)).toContain(quotaResumeTime(armedTodo));
  expect(taskStanding(armedTodo)).toContain("自动继续");
  expect(taskStanding(disarmedTodo)).toContain(quotaResumeTime(disarmedTodo));
  expect(taskStanding(disarmedTodo)).not.toContain("自动继续");

  const fixedNow = new Date(2027, 0, 2, 10, 0, 0).getTime();
  const sameDay = {
    id: "t-same-day",
    title: "Same day",
    phase: "building",
    quotaWait: {
      kind: "quota",
      providerId: "claude",
      probeAt: fixedNow + 90 * 60_000,
      userResumeAt: fixedNow + 90 * 60_000,
    },
  } as CairnTodo;
  const nextDay = {
    id: "t-next-day",
    title: "Next day",
    phase: "building",
    quotaWait: {
      kind: "quota",
      providerId: "claude",
      probeAt: new Date(2027, 0, 3, 9, 0, 0).getTime(),
      userResumeAt: new Date(2027, 0, 3, 9, 0, 0).getTime(),
    },
  } as CairnTodo;
  expect(quotaResumeTime(sameDay, fixedNow)).toBe("今天 11:30（还有 1时30分）");
  expect(quotaResumeTime(nextDay, fixedNow)).toBe("明天 09:00（还有 23时）");
});

test("quota-paused task shows recovery time and lets the user cancel and re-enable auto-resume", async () => {
  let armedAt: number | null = PROBE_AT;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: quotaPausedBootstrap(armedAt) }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/sess-1/records*": {
        status: 200,
        body: { records: [], summary: { subagentPaths: [] }, latestGlobalSeq: 0 },
      },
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
            status: "rate_limited",
            machineId: "m1",
          },
        },
      },
      "POST *api/todos/t1/resume": (req: { body?: string | null }) => {
        const parsed = req.body ? (JSON.parse(req.body) as { resume?: boolean }) : {};
        armedAt = parsed.resume ? PROBE_AT : null;
        return { status: 200, body: { userResumeAt: armedAt } };
      },
    },
  });

  await app.waitFor("Implement quota resume");
  await app.press("Implement quota resume");
  await app.waitFor("task-limit-line");
  await app.waitFor("task-quota-resume-cancel");
  expect(app.count("task-limit-line")).toBe(1);
  expect(app.shows("task-account-limit-notice")).toBe(false);
  expect(app.texts().filter((text) => text.includes("额度")).length).toBe(1);
  expect(app.texts().find((text) => text.includes("额度"))).toContain("自动继续");
  // Quota banner stays model-free; the composer's own model picker trigger intentionally shows the model.
  expect(app.texts().find((text) => text.includes("额度"))).not.toContain("claude-sonnet-4-6");
  expect(app.shows("task-model-picker-trigger")).toBe(true);
  await maybeShoot(app, "quota-resume-armed");

  await app.press("task-quota-resume-cancel");
  await app.waitFor("task-quota-resume-enable");
  expect(app.shows("task-account-limit-notice")).toBe(true);
  expect(app.shows("task-limit-line")).toBe(false);
  expect(sent(app, "POST", "/api/todos/t1/resume")).toContainEqual({ resume: false });
  await maybeShoot(app, "quota-resume-disarmed");

  await app.press("task-quota-resume-enable");
  await app.waitFor("task-quota-resume-cancel");
  expect(sent(app, "POST", "/api/todos/t1/resume")).toContainEqual({ resume: true });
  expect(app.shows("task-limit-line")).toBe(true);
});

test("switching the model from a paused task changes that task, and offers to sign in", async () => {
  const paused = quotaPausedBootstrap(PROBE_AT);
  const bootstrap = {
    ...paused,
    machines: [{ ...paused.machines[0], capabilities: { accounts: { claude: { activeAccountId: "acc-1", canSignIn: true, accounts: [{ id: "acc-1", label: "Work A" }] } } } }],
    routingSettings: { rules: [], ruleIssues: [] },
    topModels: { models: [], updatedAt: 1 },
    modelSources: {
      sources: [
        {
          provider: "anthropic",
          providerLabel: "Anthropic",
          runnable: true,
          models: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] },
            { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels: ["low", "medium", "high"] },
          ],
        },
      ],
    },
  };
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
      "GET *oar/sessions/sess-1/records*": {
        status: 200,
        body: { records: [], summary: { subagentPaths: [] }, latestGlobalSeq: 0 },
      },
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
            status: "rate_limited",
            machineId: "m1",
          },
        },
      },
      "PUT *oar/sessions/sess-1/model": { status: 200, body: { ok: true, applied: "nextTurn" } },
      "POST *machines/m1/accounts/claude/login": { status: 202, body: { loginId: "L-1" } },
      "GET *machines/m1/accounts/logins/L-1": { status: 200, body: { state: "open-url", url: "https://claude.ai/oauth" } },
    },
  });

  await app.waitFor("Implement quota resume");
  await app.press("Implement quota resume");
  await app.waitFor("task-limit-line");
  await app.press("task-account-limit-model");
  await app.waitFor("model-picker-notice");
  await app.press("model-provider-anthropic");
  await app.press("model-option-claude-opus-5-6");
  await app.waitUntil(() => sent(app, "PUT", "/api/oar/sessions/sess-1/model").length === 1);
  expect(sent(app, "PUT", "/api/oar/sessions/sess-1/model")[0]).toMatchObject({ model: { modelId: "claude-opus-5-6" } });
  expect(sent(app, "PUT", "/chief/threads/").length).toBe(0);

  await app.press("task-account-limit-model >> nth=0");
  await app.waitFor("model-picker-sign-in");
  await app.press("model-picker-sign-in");
  await app.waitUntil(() => sent(app, "POST", "/machines/m1/accounts/claude/login").length === 1);
});
