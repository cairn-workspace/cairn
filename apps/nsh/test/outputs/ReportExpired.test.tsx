import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

test("a report removed after its task was archived says so when it is opened", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "worker-attach-old",
              role: "assistant",
              content: "侧栏间距已修好，前后截图见报告。\n\n![sidebar-report.html](attachment:team-demo/old-1.html)",
              createdAt: Date.now() - 120_000,
            },
          ],
        },
      },
      "GET *api/attachments/old-1*": {
        status: 410,
        body: { error: "sidebar-report.html was removed 30 days after its task was archived", reason: "report-expired" },
      },
    },
  });
  await app.waitFor("page-card-old-1");
  await app.press("page-card-old-1");
  await app.waitFor("任务归档已满 30 天，这份报告已清理");
  await captureStep(app, "report-expired", { settleFrames: 0 });
});
