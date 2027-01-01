import { expect, test } from "nsh/test";
import { open } from "./open-app";

test("the seam beside a closing panel does not stay behind as a line over the conversation", async () => {
  const app = await open("./panel-open-close-entry.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "t", user: { id: "u1", name: "Alex Chen", locale: "zh" }, projects: [], machines: [],
          todos: [{ id: "w1", title: "同步右侧面板", projectId: null, section: "working", phase: "building", seqNum: 1, oarSessionId: "oar-w1", execution: { runtime: "claude" } }],
          chiefThreads: [{ id: "coord-1", title: "Main" }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [{ id: "m1", role: "user", content: "看看右侧面板", createdAt: 1 }] } },
    } as never,
  });
  await app.waitFor("right-panel");
  await app.wait(400);
  expect(app.shows("panel-seam-1")).toBe(true);
  await app.waitUntil(() => app.layout("composer-bar")!.width > 700, { timeout: 4000 });
  expect(app.shows("right-panel")).toBe(true);
  expect(app.shows("panel-seam-1")).toBe(false);
});
