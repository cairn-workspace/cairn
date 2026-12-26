import { expect, open, test } from "nsh/test";
import { describeMcpTool, describeTool } from "./src/lib/work-trace-tools";
import { calledTool, groupOarRecords } from "./src/lib/work-trace";

const SHOT_DIR = "dist/nsh-screenshots";

async function capture(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  await app.screenshot(`${SHOT_DIR}/${name}.png`).catch(() => undefined);
}

test("calledTool preserves MCP server names and humanizes external connector/call_mcp_tool names", () => {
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
  expect(calledTool("connector_linear__list_issues", { team: "Cairn" })).toEqual({
    name: "list_issues",
    server: "linear",
    arguments: { team: "Cairn" },
  });
  expect(describeMcpTool("github", "list_issues")).toEqual(["GitHub · List Issues", "plug"]);
  expect(describeTool("connector_linear__list_issues")).toEqual(["Linear · List Issues", "plug"]);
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

test("captures all 8 real macOS Light-mode WorkTrace and Worker UI scenes", async () => {
  const app = await open("./test/worktrace-worker-ui-entry.tsx", {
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
  await app.waitFor("trace-group");
  await app.press("trace-group");
  await app.waitFor("work-tool-row >> nth=1");
  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-tool-card");
  await app.wait(350);
  expect(app.shows("work-thought-icon")).toBe(false);
  await capture(app, "worktrace-multi-tool");

  // 3. External MCP tool (GitHub · List Issues + Linear · List Issues + plug icon + readable card)
  await app.press("scene-mcp");
  await app.waitFor("trace-group");
  await app.press("trace-group");
  await app.waitFor("work-tool-row >> nth=0");
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-tool-card");
  await app.wait(350);
  const mcpText = app.texts().join("\n");
  expect(mcpText).toContain("GitHub · List Issues");
  expect(mcpText).toContain("Linear · List Issues");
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

  // 7. Worker Coordinator messages — Option A (left-aligned CoordinatorMessage block)
  await app.press("scene-coord-a");
  await app.waitFor("coordinator-message");
  await app.waitFor("user-bubble");
  await app.waitFor("task-origin-link");
  await app.wait(350);
  expect(app.count("coordinator-message")).toBe(2);
  expect(app.count("user-bubble")).toBe(1);
  expect(app.count("task-origin-link")).toBe(1);
  await capture(app, "worker-coordinator-option-a");

  // 8. Worker Coordinator messages — Option B (right-aligned bubble with left-edge CairnMark)
  await app.press("scene-coord-b");
  await app.waitFor("coordinator-message-option-b");
  await app.waitFor("user-bubble");
  await app.wait(350);
  expect(app.count("coordinator-message-option-b")).toBe(2);
  expect(app.count("user-bubble")).toBe(1);
  await capture(app, "worker-coordinator-option-b");
});
