import { buildAutomationTriggerMessageContent } from "@cairn/shared";
import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("renders horizontal automation trigger divider instead of user bubble and opens automation on press", async () => {
  const triggerContent = buildAutomationTriggerMessageContent({
    scheduleId: "sched-daily",
    name: "Daily CI digest",
    rule: "0 9 * * 1-5",
    triggerKind: "schedule",
    prompt: "Daily CI digest\nSummarize failing workflows",
  });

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
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "rocket", color: "teal", group: null }],
          todos: [],
          machines: [{ id: "m-online", name: "MacBook Pro", online: true }],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/chief-1*": {
        status: 200,
        body: {
          messages: [
            {
              id: "msg-auto-1",
              role: "user",
              content: triggerContent,
              createdAt: 1735462800000,
              origin: "user",
            },
            {
              id: "msg-reply-1",
              role: "assistant",
              content: [{ type: "text", text: "All 3 required workflows are green on main." }],
              createdAt: 1735462812000,
            },
          ],
        },
      },
      "GET *api/schedules*": {
        status: 200,
        body: [
          {
            id: "sched-daily",
            projectId: null,
            machineId: null,
            todoId: null,
            chiefThreadId: "chief-1",
            kind: "cron",
            cron: "0 9 * * 1-5",
            prompt: "Daily CI digest\nSummarize failing workflows",
            enabled: true,
            at: null,
            tz: "UTC",
            nextRunAt: 1735549200000,
            lastRunAt: 1735462800000,
            lastRunStatus: "ok",
            pausedReason: null,
            todo: null,
            thread: { title: "Coordinator", projectName: null },
          },
        ],
      },
    },
  });

  await app.waitFor("automation-trigger-msg-auto-1", 4000);
  await app.waitFor("automation-trigger-open-sched-daily", 4000);
  expect(app.find("automation-trigger-msg-auto-1")).toBeTruthy();

  await app.screenshot(`${SHOT_DIR}/01-automation-trigger-line.png`).catch(() => undefined);

  await app.press("automation-trigger-open-sched-daily");
  await app.waitFor("automation-next", 4000);
  await app.screenshot(`${SHOT_DIR}/02-automation-trigger-opens-sheet.png`).catch(() => undefined);
});
