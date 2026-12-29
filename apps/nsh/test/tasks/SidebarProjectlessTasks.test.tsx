import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

test("projectless coordinator tasks render under Coordinator without any synthetic research project", async () => {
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
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          todos: [
            {
              id: "todo-coord-1",
              teamId: "team-demo",
              projectId: null,
              seqNum: 1,
              title: "整理本周调研纪要",
              phase: "building",
              section: "working",
              phaseAt: Date.now(),
              archivedAt: null,
            },
            {
              id: "todo-proj-1",
              teamId: "team-demo",
              projectId: "p1",
              seqNum: 2,
              title: "修复启动竞态",
              phase: "building",
              section: "working",
              phaseAt: Date.now(),
              archivedAt: null,
            },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("nav-coordinator");
  await app.waitFor("worker-row-todo-coord-1");
  await app.waitFor("worker-row-todo-proj-1");
  await new Promise((r) => setTimeout(r, 400));
  const texts = app.texts().join("\n");
  expect(texts).toContain("整理本周调研纪要");
  expect(texts).toContain("修复启动竞态");
  expect(texts).not.toContain("research-team-demo");
  await maybeShoot(app, "pr-7344-sidebar-projectless");
});
