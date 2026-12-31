import { expect, open, test } from "nsh/test";
import { describeMcpTool, describeTool } from "../../src/lib/work-trace-tools";
import { renderForwardedSteerText } from "../../../../packages/shared/src/protocol/task-request";
import { calledTool, groupOarRecords } from "../../src/lib/work-trace";
import { groupTitle } from "../../src/lib/trace-text";

const SHOT_DIR = "dist/nsh-screenshots";

async function capture(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  await app.screenshot(`${SHOT_DIR}/${name}.png`).catch(() => undefined);
}

test("calledTool unwraps all MCP envelopes including mcp_call_tool, nested call_mcp_tool, and underscores", () => {
  expect(
    calledTool("call_mcp_tool", {
      ServerName: "github",
      ToolName: "list_issues",
      Arguments: { state: "open" },
    }),
  ).toEqual({
    name: "list_issues",
    server: "github",
    arguments: { state: "open" },
  });
  expect(
    calledTool("mcp_call_tool", {
      name: "connector_google_calendar__list_events",
      arguments: { calendarId: "primary" },
    }),
  ).toEqual({
    name: "list_events",
    server: "google_calendar",
    arguments: { calendarId: "primary" },
  });
  expect(
    calledTool("call_mcp_tool", {
      ServerName: "cairn",
      ToolName: "mcp_call_tool",
      Arguments: {
        name: "connector_github__list_issues",
        arguments: { state: "open" },
      },
    }),
  ).toEqual({
    name: "list_issues",
    server: "github",
    arguments: { state: "open" },
  });
  expect(calledTool("connector_linear__list_issues", { team: "Cairn" })).toEqual({
    name: "list_issues",
    server: "linear",
    arguments: { team: "Cairn" },
  });
  expect(calledTool("mcp__google_drive__search_files", { query: "spec" })).toEqual({
    name: "search_files",
    server: "google_drive",
    arguments: { query: "spec" },
  });
  expect(describeMcpTool("github", "list_issues")).toEqual({ title: "GitHub · list_issues", icon: "plug" });
  expect(describeTool("connector_linear__list_issues")).toEqual({ title: "Linear · list_issues", icon: "plug" });
  const grouped = groupOarRecords(
    [
      {
        sessionId: "s-mcp",
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1000,
        kind: "tool",
        payload: {
          callId: "c1",
          stage: "ended",
          result: "ok",
          tool: "mcp_call_tool",
          input: { name: "connector_github__list_issues", arguments: { state: "open" } },
        },
      },
      {
        sessionId: "s-mcp",
        runEpoch: 1,
        oarSeq: 2,
        globalSeq: 2,
        at: 2000,
        kind: "tool",
        payload: {
          callId: "c2",
          stage: "ended",
          result: "ok",
          tool: "connector_linear__list_issues",
          input: { team: "Cairn" },
        },
      },
    ],
    false,
  );
  const steps = grouped.find((it) => it.kind === "work")?.steps ?? [];
  expect(groupTitle(steps, false, "zh")).toBe("调用了 GitHub 和 Linear");
  expect(groupTitle(steps, false, "en")).toBe("Called GitHub and Linear");
});

test("groupOarRecords tags coordinator origin and steer-followup records as sender coordinator", () => {
  const items = groupOarRecords(
    [
      {
        sessionId: "s1",
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1000,
        kind: "user",
        payload: { text: "from coord", origin: "coordinator" },
      },
      {
        sessionId: "s1",
        runEpoch: 1,
        oarSeq: 2,
        globalSeq: 2,
        at: 2000,
        kind: "user",
        payload: { text: "steer msg", clientMessageId: "steer-followup-s1-1" },
      },
      {
        sessionId: "s1",
        runEpoch: 1,
        oarSeq: 3,
        globalSeq: 3,
        at: 3000,
        kind: "user",
        payload: { text: "owner msg" },
      },
    ],
    false,
  );
  expect(items.map((it) => it.sender)).toEqual(["coordinator", "coordinator", undefined]);
});

test("groupOarRecords extracts Coordinator briefing alongside owner verbatim words on steer_task records", () => {
  const items = groupOarRecords(
    [
      {
        sessionId: "s-steer",
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1000,
        kind: "user",
        payload: {
          origin: "coordinator",
          text: renderForwardedSteerText({
            ownerMessages: ["Only owner words"],
          }),
        },
      },
      {
        sessionId: "s-steer",
        runEpoch: 1,
        oarSeq: 2,
        globalSeq: 2,
        at: 2000,
        kind: "user",
        payload: {
          origin: "coordinator",
          clientMessageId: "steer-followup-s-steer-2",
          text: renderForwardedSteerText({
            ownerMessages: ["Owner words with note"],
            coordinatorNote: "Check RightPanel.tsx before editing.",
          }),
        },
      },
    ],
    false,
  );
  expect(items[0]?.text).toBe("Only owner words");
  expect(items[0]?.briefing).toBeUndefined();
  expect(items[1]?.text).toBe("Owner words with note");
  expect(items[1]?.briefing).toBe("Check RightPanel.tsx before editing.");
});

test("captures all 8 real macOS Light-mode WorkTrace and Worker UI scenes", async () => {
  const app = await open("../worktrace-worker-ui-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 960,
    height: 640,
  });

  // 1. Single-step thought exposed at outer level, NO left icon
  await app.waitFor("work-thought-row");
  expect(app.shows("work-thought-icon")).toBe(false);
  await app.press("work-thought-row");
  await app.waitFor("work-thought-text");
  await app.wait(350);
  await capture(app, "worktrace-thought-single");

  // 2. Multi-step work trace (thought + built-in tool)
  await app.press("scene-multi-tool");
  await app.waitFor("trace-turn");
  await app.press("trace-turn");
  await app.waitFor("work-tool-row >> nth=1");
  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-tool-card");
  await app.wait(350);
  expect(app.shows("work-thought-icon")).toBe(false);
  await capture(app, "worktrace-multi-tool");

  // 3. External MCP tool (GitHub list_issues + Linear list_issues + plug icon + readable card)
  await app.press("scene-mcp");
  await app.waitFor("trace-turn");
  await app.press("trace-turn");
  await app.waitFor("work-tool-row >> nth=0");
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-tool-card");
  await app.wait(350);
  const mcpText = app.texts().join("\n");
  expect(mcpText).toContain("GitHub");
  expect(mcpText).toContain("Linear");
  expect(mcpText).toContain("list_issues");
  expect(mcpText).toContain("repo: cairn-workspace/cairn");
  expect(mcpText).not.toContain('"ServerName":');
  await capture(app, "worktrace-mcp");

  // 4. Remembered step row with exclusive sparkles + unified StepExpandCard
  await app.press("scene-remembered");
  await app.waitFor("work-remembered-row");
  await app.press("work-remembered-toggle");
  await app.waitFor("work-remembered-card");
  await app.wait(350);
  expect(app.shows("work-remembered-undo")).toBe(true);
  await capture(app, "worktrace-remembered");

  // 5. Image step grid (16px icon + traceLocale Chinese copy) + CheckoutBranchRow
  await app.press("scene-images-branch");
  await app.waitFor("task-checkout-branch");
  await app.waitFor("trace-image-grid");
  await app.wait(450);
  const imgText = app.texts().join("\n");
  expect(imgText).toContain("查看了 2 张图片");
  expect(imgText).toContain("已创建工作目录");
  await capture(app, "worktrace-images-branch");

  // 6. Sleeping Worker bottom with no Recap banner
  await app.press("scene-no-recap");
  await app.waitFor("task-thread-tab-t-worker-demo");
  await app.waitFor("task-thread-composer-bar");
  await app.wait(350);
  expect(app.shows("task-recap-banner-t-worker-demo")).toBe(false);
  expect(app.shows("task-recap-badge")).toBe(false);
  await capture(app, "worker-no-recap");

  // 7. Worker Coordinator messages — right-aligned UserBubble with always-visible [message] origin footer (no icon beside bubble, no inner header)
  await app.press("scene-coord-final");
  await app.waitFor("task-origin-link");
  await app.waitFor("coordinator-message-origin");
  await app.waitFor("user-bubble");
  await app.wait(350);
  expect(app.shows("coordinator-message-icon")).toBe(false);
  expect(app.count("user-bubble")).toBe(3);
  expect(app.count("task-origin-link")).toBe(1);
  expect(app.count("coordinator-message-origin")).toBe(1);
  await capture(app, "worker-coordinator-final");

  await app.press("scene-steer-briefing");
  await app.waitFor("coordinator-briefing-indicator");
  await app.wait(350);
  expect(app.count("user-bubble")).toBe(2);
  expect(app.count("coordinator-message-origin")).toBe(1);
  expect(app.count("coordinator-briefing-indicator")).toBe(1);
  const steerTexts = app.texts().join("\n");
  expect(steerTexts).toContain("请先修复右侧任务列表的排序问题");
  expect(steerTexts).toContain("顺便把已完成和已归档拆成两个折叠分组");
  await app.hover("coordinator-message-origin");
  await app.waitFor("coordinator-briefing-tooltip");
  await app.wait(200);
  const tooltipTexts = app.texts().join("\n");
  expect(tooltipTexts).toContain("Coordinator 附注");
  expect(tooltipTexts).toContain("RightPanel.tsx");
  await capture(app, "worker-steer-briefing");
});
