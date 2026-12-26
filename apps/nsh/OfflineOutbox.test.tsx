import { expect, test } from "nsh/test";
import type { OfflineOutboxItem } from "./src/lib/offline-outbox";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

test("offline and failed outbox bubbles match SendQueuedNow style and notify errors via toast", async () => {
  let retryMode: "fail" | "ok" = "fail";
  const retriedMessages: Array<{ id: string; role: string; content: string; createdAt: number }> = [];
  const retriedBodies: Array<Record<string, unknown>> = [];
  const outbox: OfflineOutboxItem[] = [
    {
      clientMessageId: "cid-offline-1",
      hostKey: "https://cairn.test",
      scopeKey: "conv:conv-demo",
      scope: { kind: "conversation", conversationId: "conv-demo", projectId: null, teamId: "team-demo" },
      content: "Check staging deployment logs once connection returns",
      createdAt: Date.now() - 45_000,
      status: "offline",
      error: null,
    },
    {
      clientMessageId: "cid-failed-2",
      hostKey: "https://cairn.test",
      scopeKey: "conv:conv-demo",
      scope: { kind: "conversation", conversationId: "conv-demo", projectId: null, teamId: "team-demo" },
      content: "Upload oversized binary dump",
      replyUiContext: "[ReplyUi state: n=9]",
      createdAt: Date.now() - 15_000,
      status: "failed",
      error: "Payload too large",
    },
  ];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.OFFLINE_OUTBOX]: JSON.stringify(outbox),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [
            {
              id: "conv-demo",
              teamId: "team-demo",
              projectId: null,
              title: "Coordinator",
              createdAt: Date.now() - 120_000,
              updatedAt: Date.now() - 60_000,
            },
          ],
        },
      },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: { records: [], summary: {}, latestGlobalSeq: 0 },
      },
      "GET *api/conversations/conv-demo/messages*": () => ({
        status: 200,
        body: {
          messages: [
            {
              id: "m-1",
              role: "user",
              content: "Status check on release pipeline?",
              createdAt: Date.now() - 100_000,
            },
            {
              id: "m-2",
              role: "assistant",
              content: "All release checks are green and ready for staging.",
              createdAt: Date.now() - 90_000,
            },
            ...retriedMessages,
          ],
        },
      }),
      "POST *api/conversations/conv-demo/messages*": (request) => {
        const body = (typeof request.body === "string" ? JSON.parse(request.body) : (request.body ?? {})) as Record<string, unknown>;
        if (body?.clientMessageId === "cid-offline-1") {
          return { status: 503, body: { error: "Offline" } };
        }
        if (retryMode === "fail") {
          return { status: 413, body: { error: "Payload too large" } };
        }
        retriedBodies.push(body);
        const msg = {
          id: "m-retried-2",
          role: "user",
          content: String(body?.content ?? "Upload oversized binary dump"),
          createdAt: Date.now(),
        };
        retriedMessages.push(msg);
        return { status: 200, body: { message: msg } };
      },
    },
  });

  await app.waitFor("offline-retry-cid-offline-1");
  await app.waitFor("offline-retry-cid-failed-2");
  expect(app.shows("offline-actions-cid-offline-1")).toBe(false);
  expect(app.shows("offline-actions-cid-failed-2")).toBe(false);
  expect(app.shows("offline-withdraw-cid-offline-1")).toBe(false);
  expect(app.shows("offline-withdraw-cid-failed-2")).toBe(false);

  const initialTexts = app.texts();
  expect(initialTexts).not.toContain("等待网络");
  expect(initialTexts).not.toContain("Waiting for network");
  expect(initialTexts).not.toContain("撤回");
  expect(initialTexts).not.toContain("移除");
  expect(initialTexts.some((line) => line.includes("Payload too large"))).toBe(false);
  expect(initialTexts.some((line) => line.includes("立即发送") || line.includes("Send now"))).toBe(true);
  expect(initialTexts.some((line) => line.includes("重试") || line.includes("Retry"))).toBe(true);

  await app.screenshot("dist/nsh-screenshots/01-offline-outbox-initial-light.png").catch(() => undefined);
  await app.press("offline-retry-cid-failed-2");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Payload too large")));
  expect(app.shows("offline-retry-cid-failed-2")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/02-offline-outbox-toast-light.png").catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));

  retryMode = "ok";
  await app.press("offline-retry-cid-failed-2");
  await app.waitUntil(() => !app.shows("offline-retry-cid-failed-2"));
  expect(app.shows("offline-retry-cid-offline-1")).toBe(true);
  expect(retriedBodies.at(-1)?.content).toBe("Upload oversized binary dump");
  expect(retriedBodies.at(-1)?.replyUiContext).toBe("[ReplyUi state: n=9]");
  await app.screenshot("dist/nsh-screenshots/03-offline-outbox-recovered-light.png").catch(() => undefined);
});
