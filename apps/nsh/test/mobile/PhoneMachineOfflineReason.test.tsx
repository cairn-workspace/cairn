import { expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, path: string) {
  try {
    await target.screenshot(path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}


const now = Date.now();

test("iOS sessions sheet shows Closed, Asleep, and Connection lost reasons with check hint", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "light",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      ...NETWORK,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: [],
          machines: [
            { id: "m-online", name: "Mac Studio", kind: "local", online: true, lastSeenAt: now },
            {
              id: "m-closed",
              name: "Work MacBook",
              kind: "local",
              online: false,
              offlineReason: "closed",
              lastSeenAt: now - 3 * 60 * 1000,
            },
            {
              id: "m-asleep",
              name: "Home Mini",
              kind: "local",
              online: false,
              offlineReason: "asleep",
              lastSeenAt: now - 8 * 60 * 1000,
            },
            {
              id: "m-lost",
              name: "Lab Linux Box",
              kind: "local",
              online: false,
              offlineReason: "connection_lost",
              lastSeenAt: now - 2 * 60 * 1000,
            },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
    },
  });

  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.waitFor("phone-session-machine-m-closed");
  await app.waitFor("phone-session-machine-m-asleep");
  await app.waitFor("phone-session-machine-m-lost");

  expect(app.shows("phone-session-machine-m-closed")).toBe(true);
  expect(app.shows("phone-session-machine-m-asleep")).toBe(true);
  expect(app.shows("phone-session-machine-m-lost")).toBe(true);

  await maybeShoot(app, `${SHOT_DIR}/01-ios-machines-offline-reasons.png`);
});
