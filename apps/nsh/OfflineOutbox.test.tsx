import { expect, test } from "nsh/test";
import type { OfflineOutboxItem } from "./src/lib/offline-outbox";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const shotDir = () => process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("renders persisted offline outbox bubbles with waiting and failed states and allows withdraw", async () => {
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
          user: { id: "u1", name: "Alex Chen", locale: "en-US" },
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
      "GET *api/conversations/conv-demo/messages*": {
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
          ],
        },
      },
      "POST *api/conversations/conv-demo/messages*": {
        status: 503,
        body: { error: "Offline" },
      },
    },
  });

  await app.waitFor("offline-actions-cid-offline-1");
  await app.waitFor("offline-actions-cid-failed-2");
  expect(app.shows("offline-retry-cid-offline-1")).toBe(true);
  expect(app.shows("offline-withdraw-cid-offline-1")).toBe(true);
  expect(app.shows("offline-retry-cid-failed-2")).toBe(true);
  expect(app.shows("offline-withdraw-cid-failed-2")).toBe(true);

  await app.wait(150);
  await app.screenshot(`${shotDir()}/offline-outbox-macos-light.png`).catch(() => undefined);

  await app.press("offline-withdraw-cid-offline-1");
  await app.wait(150);
  expect(app.shows("offline-actions-cid-offline-1")).toBe(false);
  expect(app.shows("offline-actions-cid-failed-2")).toBe(true);
});
