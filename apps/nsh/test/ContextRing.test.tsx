import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "./open-app";

const MOCK_BREAKDOWN = {
  source: "runtime",
  runtime: "antigravity",
  model: "claude-sonnet-5-5",
  tokens: 278_166,
  contextWindow: 1_000_000,
  compactAt: 367_000,
  deltaTokens: 7_600,
  categories: [
    { key: "messages", name: "Messages", tokens: 218_566, kind: "used" },
    {
      key: "mcp_tools",
      name: "MCP tools",
      tokens: 14_000,
      kind: "used",
      items: [
        { name: "cairn_reply_to_owner", tokens: 1_850 },
        { name: "cairn_create_todo", tokens: 2_340 },
        { name: "cairn_list_projects", tokens: 980 },
        { name: "github_pull_request_read", tokens: 1_620 },
      ],
    },
    { key: "system_tools", name: "System tools", tokens: 12_000, kind: "used" },
    { key: "system_prompt", name: "System prompt", tokens: 10_500, kind: "used" },
    {
      key: "skills",
      name: "Skills",
      tokens: 7_200,
      kind: "used",
      items: [
        { name: "diagnosing-bugs", tokens: 1_120 },
        { name: "verify-cairn", tokens: 1_450 },
        { name: "ui-acceptance-report", tokens: 980 },
      ],
    },
    { key: "mcp_instructions", name: "MCP server instructions", tokens: 5_400, kind: "used" },
    {
      key: "custom_agents",
      name: "Custom agents",
      tokens: 1_900,
      kind: "used",
      items: [
        { name: "research", tokens: 620 },
        { name: "worker", tokens: 1_280 },
      ],
    },
    {
      key: "memory_files",
      name: "Memory files",
      tokens: 1_000,
      kind: "used",
      items: [
        { name: "team/MEMORY.md", tokens: 620, tag: "memory", preview: "Reply concisely in Chinese with before/after tables." },
        { name: "project/MEMORY.md", tokens: 380, tag: "memory", preview: "Run native apps/nsh screenshots on macmini only." },
      ],
    },
    { key: "delta_since_update", name: "New since last update", tokens: 7_600, kind: "used" },
    { key: "autocompact_buffer", name: "Autocompact buffer", tokens: 633_000, kind: "reserved" },
    { key: "free_space", name: "Free space", tokens: 88_834, kind: "free" },
    {
      key: "mcp_tools_deferred",
      name: "MCP tools (deferred)",
      tokens: 251_000,
      kind: "deferred",
      items: [
        { name: "browser_screenshot", tokens: 1_420 },
        { name: "linear_search_issues", tokens: 1_190 },
      ],
    },
    { key: "system_tools_deferred", name: "System tools (deferred)", tokens: 19_000, kind: "deferred" },
  ],
  sessionInjections: [
    {
      name: "Coordinator Protocol",
      tokens: 4_820,
      tag: "system",
      preview: "You are the Cairn Coordinator. Verify claims against running state before replying.",
    },
    {
      name: "Team Memory (MEMORY.md)",
      tokens: 642,
      tag: "memory",
      preview: "Prefer concise Chinese replies. Always attach Light-mode screenshots.",
    },
  ],
  turnInjections: [
    {
      turnIndex: 3,
      turnId: "turn-3",
      at: 1_798_683_500_000,
      trigger: "user",
      totalTokens: 1_480,
      injectedTokens: 1_060,
      userTokens: 420,
      parts: [
        {
          kind: "memory_tail",
          label: "Memory delta",
          tokens: 640,
          chars: 210,
          preview: "[Memory updated]\nUser requested per-turn injection breakdown inside Context popover.",
        },
        {
          kind: "reanchor",
          label: "Re-anchor",
          tokens: 420,
          chars: 140,
          preview: "[Reminder]\nNever claim done without verified runtime evidence.",
        },
        {
          kind: "user_input",
          label: "User input",
          tokens: 420,
          chars: 32,
          preview: "把上下文打磨成这样，让我可以清晰看到每次注入。",
        },
      ],
    },
    {
      turnIndex: 2,
      turnId: "turn-2",
      at: 1_798_683_200_000,
      trigger: "worker_completion",
      totalTokens: 920,
      injectedTokens: 320,
      userTokens: 600,
      parts: [
        {
          kind: "system_wrapper",
          label: "worker_completion Wrapper",
          tokens: 320,
          chars: 180,
          preview: "[worker_completion]\nClose this turn by calling reply_to_owner.",
        },
        {
          kind: "user_input",
          label: "Wake Payload",
          tokens: 600,
          chars: 120,
          preview: "Issue #8853 created (Feature, P1).",
        },
      ],
    },
  ],
};

function makeNetwork(onBreakdownHit: () => void): OpenOptions["network"] {
  return {
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Ian" },
        projects: [{ id: "proj-1", name: "Cairn", path: "/tmp/cairn" }],
        todos: [],
        machines: [],
        providers: {
          providers: [{ id: "antigravity", providerId: "antigravity", label: "Antigravity" }],
        },
        topModels: {
          models: [
            {
              provider: "antigravity",
              modelId: "claude-sonnet-5-5",
              label: "Claude Sonnet 5.5",
              thinkingLevel: "high",
            },
          ],
        },
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: {
          threadId: "chief-1",
          chief: {
            conversationModel: {
              choice: { provider: "antigravity", modelId: "claude-sonnet-5-5", thinkingLevel: "high" },
            },
            context: { tokens: 278_166, contextWindow: 1_000_000, compactAt: 367_000 },
          },
        },
      },
    }),
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          {
            id: "msg-1",
            role: "user",
            content: "把上下文面板打磨成参考图这样，能看清每次注入",
            createdAt: 1_798_683_500_000,
          },
          {
            id: "msg-2",
            role: "assistant",
            content: "已完成上下文面板升级，点击右下角上下文圆环即可查看分类占比与每次注入明细。",
            createdAt: 1_798_683_510_000,
          },
        ],
      },
    }),
    "GET *api/teams/team-demo/chief/threads/chief-1": () => ({
      status: 200,
      body: {
        conversationModel: {
          choice: { provider: "antigravity", modelId: "claude-sonnet-5-5", thinkingLevel: "high" },
        },
        context: { tokens: 278_166, contextWindow: 1_000_000, compactAt: 367_000 },
      },
    }),
    "GET *api/teams/team-demo/chief/threads/chief-1/context-breakdown*": () => {
      onBreakdownHit();
      return { status: 200, body: MOCK_BREAKDOWN };
    },
    "GET *oar/sessions*": () => ({
      status: 200,
      body: { sessions: [], records: [], hasMore: false },
    }),
  };
}

test("ContextRing popover renders breakdown, auto-compact threshold, and expandable injections", async () => {
  let breakdownHits = 0;
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: makeNetwork(() => {
      breakdownHits += 1;
    }),
  });

  await app.waitFor("context-ring-trigger");
  expect(breakdownHits).toBe(0);
  await new Promise((r) => setTimeout(r, 300));
  await app.screenshot("dist/nsh-screenshots/context-closed.png").catch(() => {});

  await app.press("context-ring-trigger");
  await app.waitFor("context-usage");
  await app.waitFor("context-group-turn_injections");
  expect(breakdownHits).toBe(1);
  await new Promise((r) => setTimeout(r, 650));
  await app.screenshot("dist/nsh-screenshots/context-overview.png").catch(() => {});

  // Expand per-turn injections and turn 3 preview
  await app.press("context-group-turn_injections");
  await app.waitFor("context-turn-3");
  await new Promise((r) => setTimeout(r, 450));
  await app.press("context-turn-3");
  await new Promise((r) => setTimeout(r, 550));
  await app.screenshot("dist/nsh-screenshots/context-turn-injections.png").catch(() => {});

  // Collapse per-turn injections and expand MCP tools + Memory files
  await app.press("context-group-turn_injections");
  await app.waitFor("context-group-cat-mcp_tools");
  await app.press("context-group-cat-mcp_tools");
  await app.waitFor("context-group-cat-memory_files");
  await app.press("context-group-cat-memory_files");
  await new Promise((r) => setTimeout(r, 350));
  await app.press("context-item-cat-memory_files-0");
  await new Promise((r) => setTimeout(r, 550));
  await app.screenshot("dist/nsh-screenshots/context-items-expanded.png").catch(() => {});
});
