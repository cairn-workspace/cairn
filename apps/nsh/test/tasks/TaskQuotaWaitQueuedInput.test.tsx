import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const PROBE_AT = Date.now() + 30 * 60_000;
const QUOTA_REASON = "No account can run this now; queued to run as soon as one has quota again.";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

function quotaWaitBootstrap() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [
      {
        id: "t1",
        title: "Quota wait delivery check",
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
          userResumeAt: PROBE_AT,
        },
      },
    ],
    machines: [{ id: "m1", name: "Studio Mac", online: true, capabilities: {} }],
  };
}

test("task waiting for quota offers Send, keeps new messages in queuedInputs, and shows reason on Send now retry", async () => {
  let quotaAvailable = false;
  let queuedInputs: Array<{ clientMessageId: string; text: string; at: number }> = [];
  let records: Array<{ id: string; globalSeq: number; kind: string; text: string; clientMessageId?: string }> = [];
  let lastClientMessageId = "";

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: quotaWaitBootstrap() }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/sess-1/records*": () => ({
        status: 200,
        body: { records, summary: { subagentPaths: [] }, latestGlobalSeq: records.length },
      }),
      "GET *oar/sessions/sess-1/model": {
        status: 200,
        body: { effective: { provider: "anthropic", modelId: "claude-sonnet-4-6" } },
      },
      "GET *oar/sessions/sess-1": () => ({
        status: 200,
        body: {
          session: {
            id: "sess-1",
            runtime: "claude",
            status: quotaAvailable ? "running" : "rate_limited",
            machineId: "m1",
            queuedInputs,
          },
        },
      }),
      "POST *oar/sessions/sess-1/input": (req: { body?: string | null }) => {
        const body = req.body ? (JSON.parse(req.body) as { text: string; clientMessageId: string; arrival?: string }) : { text: "", clientMessageId: "c1" };
        lastClientMessageId = body.clientMessageId;
        if (!quotaAvailable) {
          if (!queuedInputs.some((q) => q.clientMessageId === body.clientMessageId)) {
            queuedInputs = [...queuedInputs, { clientMessageId: body.clientMessageId, text: body.text, at: Date.now() }];
          }
          return { status: 200, body: { ok: true, queued: true, reason: QUOTA_REASON } };
        }
        queuedInputs = queuedInputs.filter((q) => q.clientMessageId !== body.clientMessageId);
        records = [...records, { id: "rec-1", globalSeq: 1, kind: "user", text: body.text, clientMessageId: body.clientMessageId }];
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("Quota wait delivery check");
  await app.press("Quota wait delivery check");
  await app.waitFor("task-limit-line");

  expect(app.shows("task-thread-stop-btn")).toBe(false);
  expect(app.shows("task-thread-talk-btn") || app.shows("task-thread-send-btn")).toBe(true);

  await app.type("task-thread-composer-input", "Please continue once quota returns");
  expect(app.shows("task-thread-send-btn")).toBe(true);
  expect(app.shows("task-thread-stop-btn")).toBe(false);
  await app.press("task-thread-send-btn");

  await app.waitUntil(() => lastClientMessageId.length > 0 && app.shows(`queued-send-now-${lastClientMessageId}`));
  expect(app.shows("task-thread-stop-btn")).toBe(false);
  expect(app.shows("task-thread-talk-btn") || app.shows("task-thread-send-btn")).toBe(true);
  await maybeShoot(app, "01-quota-wait-queued");

  await app.press(`queued-send-now-${lastClientMessageId}`);
  await app.waitFor("toast-banner");
  expect(app.texts().some((text) => text.includes(QUOTA_REASON))).toBe(true);
  expect(app.shows(`queued-send-now-${lastClientMessageId}`)).toBe(true);
  await maybeShoot(app, "02-quota-wait-send-now-still-waiting");

  quotaAvailable = true;
  await app.press(`queued-send-now-${lastClientMessageId}`);
  await app.waitUntil(() => !app.shows(`queued-send-now-${lastClientMessageId}`));
});
