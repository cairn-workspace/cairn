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
import type { CairnTodo } from "./src/api/types";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { quotaResumeArmed, quotaResumeTime, taskStanding } from "./src/lib/task-standing";
import { open } from "./test/open-app";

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
  expect(taskStanding(armedTodo)).toContain(quotaResumeTime(armedTodo));
  expect(taskStanding(armedTodo)).toContain("自动继续");
  expect(taskStanding(disarmedTodo)).toContain(quotaResumeTime(disarmedTodo));
  expect(taskStanding(disarmedTodo)).not.toContain("自动继续");
});

test("quota-paused task shows recovery time and lets the user cancel and re-enable auto-resume", async () => {
  let armedAt: number | null = PROBE_AT;
  const app = await open("./App.tsx", {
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
  await app.waitFor("task-account-limit-notice");
  await app.waitFor("task-quota-resume-cancel");
  expect(app.count("task-account-limit-notice")).toBe(1);
  expect(app.texts().filter((text) => text.includes("额度")).length).toBe(1);
  expect(app.texts().find((text) => text.includes("额度"))).toContain("自动继续");
  expect(app.texts().some((text) => text.includes("claude-sonnet-4-6"))).toBe(false);
  await maybeShoot(app, "quota-resume-armed");

  await app.press("task-quota-resume-cancel");
  await app.waitFor("task-quota-resume-enable");
  expect(sent(app, "POST", "/api/todos/t1/resume")).toContainEqual({ resume: false });
  await maybeShoot(app, "quota-resume-disarmed");

  await app.press("task-quota-resume-enable");
  await app.waitFor("task-quota-resume-cancel");
  expect(sent(app, "POST", "/api/todos/t1/resume")).toContainEqual({ resume: true });
});
