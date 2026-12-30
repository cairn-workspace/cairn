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
import { TAKEOVER_HANDED_BACK } from "../../../../packages/shared/src/protocol/computer-tool-constants";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

async function startWithTakeover(call: Record<string, unknown>) {
  let acquired = 0;
  let screenMode: string | null = null;
  const computers = [
    {
      id: "b-app",
      kind: "browser",
      scopeKey: "browser:m-gui",
      state: "running",
      machine: { id: "m-gui", name: "Studio Mac", online: true },
      controlHolder: "none",
      handoffReason: "login",
      activity: null,
    },
  ];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m-user", role: "user", content: "帮我登录", createdAt: 1 },
            {
              id: "takeover-1",
              role: "assistant",
              content: { kind: "toolcall", call },
              createdAt: 2,
            },
          ],
        },
      },
      "GET *api/computers*": { status: 200, body: { computers } },
      "POST *api/teams/team-demo/computers/*/control": () => {
        acquired += 1;
        return { status: 200, body: { leaseId: `lease-${acquired}` } };
      },
      "POST *api/teams/team-demo/computers/*/screen": (request) => {
        const parsed = JSON.parse(String(request.body)) as { kind?: string };
        screenMode = parsed.kind ?? null;
        return { status: 200, body: { path: "/ws/screen/mock", wsProtocols: [] } };
      },
      "DELETE *api/teams/team-demo/computers/*/control": { status: 200, body: { ok: true } },
    },
  });
  return { app, stats: () => ({ acquired, screenMode }) };
}

test("waiting takeover card shows reason and countdown and opens live screen with control", async () => {
  const { app, stats } = await startWithTakeover({
    name: "request_takeover",
    arguments: { reason: "登录 GitHub" },
    startedAt: Date.now(),
  });
  await app.waitFor("takeover-card-takeover-1");
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "pr2-takeover-card");
  const before = app.texts().join(" ");
  expect(before).toContain("需要你登录");
  expect(before).toContain("登录 GitHub");
  expect(before).toContain("还剩");
  await app.press("takeover-open");
  await app.waitFor("computer-live-container");
  await app.waitUntil(() => stats().screenMode === "control");
  expect(stats().acquired).toBe(1);
  expect(stats().screenMode).toBe("control");
});

test("handed-back takeover card renders handed-back receipt", async () => {
  const { app } = await startWithTakeover({
    name: "request_takeover",
    arguments: { reason: "登录 GitHub" },
    startedAt: Date.now() - 60_000,
    endedAt: Date.now(),
    result: TAKEOVER_HANDED_BACK,
  });
  await app.waitFor("takeover-receipt-takeover-1");
  const text = app.texts().join(" ");
  expect(text).toContain("已交还");
  expect(text).toContain("Coordinator 已继续");
});

test("timed-out takeover card renders not-done receipt with retry button", async () => {
  const { app, stats } = await startWithTakeover({
    name: "request_takeover",
    arguments: { reason: "登录 GitHub" },
    startedAt: Date.now() - 960_000,
    endedAt: Date.now(),
    result: "Timed out waiting for handoff.",
  });
  await app.waitFor("takeover-receipt-takeover-1");
  const text = app.texts().join(" ");
  expect(text).toContain("没有完成");
  expect(text).toContain("可以再来一次");
  await app.press("takeover-retry");
  await app.waitFor("computer-live-container");
  expect(stats().acquired).toBe(1);
});
