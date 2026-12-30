export interface RichTimelineFixtureOptions {
  readonly now?: number;
}

export function createRichTimelineFixture(options: RichTimelineFixtureOptions = {}) {
  const now = options.now ?? 1_770_000_000_000;
  const ago = (ms: number) => now - ms;

  const coordinatorMarkdownReply = [
    "Audit complete across Coordinator and Worker timeline surfaces.",
    "",
    "- Unified `ConversationSurface` renders Coordinator and Worker timelines.",
    "- Scroll edge fades remain anchored across multi-screen transcripts.",
    "",
    "| Surface | Mode | Status |",
    "| --- | --- | --- |",
    "| Coordinator | `main` | Verified |",
    "| Worker | `drawer` | Verified |",
    "",
    "```ts",
    "export const renderTimeline = (items: readonly string[]) => items.filter(Boolean);",
    "```",
  ].join("\n");

  const workerMarkdownReply = [
    "Verified all timeline elements in Worker mode:",
    "",
    "- User and assistant bubbles, collapsed/expanded tool calls, thinking trace",
    "- Approval card, queued steer follow-up, and multi-screen scroll edge fade",
    "",
    "```ts",
    "const surface = { mode: 'worker', scrollEdgeFade: true } as const;",
    "```",
  ].join("\n");

  const coordinatorMessages = [
    { id: "m-rich-1", role: "user", content: "Audit the timeline rendering across Coordinator and Worker modes.", createdAt: ago(120_000) },
    { id: "m-rich-2", role: "assistant", content: "Auditing bubbles, tool calls, thinking traces, approval cards, and steer queues.", createdAt: ago(115_000) },
    {
      id: "m-rich-3",
      role: "assistant",
      content: {
        kind: "toolcall",
        call: {
          id: "call-read-surface",
          name: "read_file",
          arguments: { path: "apps/nsh/src/features/conversation/ConversationSurface.tsx" },
          result: { lines: 168, ok: true },
          startedAt: ago(112_000),
          endedAt: ago(110_000),
        },
      },
      createdAt: ago(110_000),
    },
    {
      id: "m-rich-4",
      role: "assistant",
      content: {
        kind: "toolcall",
        call: {
          id: "call-dispatch-t1",
          name: "dispatch_task",
          arguments: { title: "Unify transcript surface" },
          result: { id: "t1", todoId: "t1", workerSessionId: "s-worker-1" },
          startedAt: ago(105_000),
          endedAt: ago(103_000),
        },
      },
      createdAt: ago(103_000),
    },
    { id: "m-rich-5", role: "user", content: "Check long multi-screen transcripts and scroll edge fades.", createdAt: ago(95_000) },
    { id: "m-rich-6", role: "assistant", content: "Verified scroll container clamping, sticky bottom, and top/bottom scroll edge fades.", createdAt: ago(90_000) },
    { id: "m-rich-7", role: "user", content: "Share the markdown summary table and TypeScript code block.", createdAt: ago(70_000) },
    { id: "m-rich-8", role: "assistant", content: coordinatorMarkdownReply, createdAt: ago(60_000) },
    { id: "m-rich-9", role: "user", content: "Confirm queued steer instructions and pending approval card in Worker mode.", createdAt: ago(40_000) },
    { id: "m-rich-10", role: "assistant", content: "Queued steer bar and AskUserQuestion approval card are active in the Worker timeline.", createdAt: ago(30_000) },
  ];

  const workerRecords = [
    { globalSeq: 1, oarSeq: 1, sessionId: "s-worker-1", runEpoch: 1, kind: "user", at: ago(100_000), payload: { text: "Verify unified ConversationSurface rendering across all rich timeline states." } },
    { globalSeq: 2, oarSeq: 2, sessionId: "s-worker-1", runEpoch: 1, kind: "thinking", at: ago(98_000), payload: { text: "Inspecting ConversationSurface, WorkTrace disclosure blocks, and scroll edge fade bindings." } },
    {
      globalSeq: 3, oarSeq: 3, sessionId: "s-worker-1", runEpoch: 1, kind: "tool", at: ago(95_000),
      payload: { callId: "w-tool-1", stage: "ended", result: "ok", tool: "read_file", input: { path: "apps/nsh/src/features/conversation/conversation-timeline.ts" }, output: "Read 142 lines" },
    },
    {
      globalSeq: 4, oarSeq: 4, sessionId: "s-worker-1", runEpoch: 1, kind: "tool", at: ago(92_000),
      payload: { callId: "w-tool-2", stage: "ended", result: "ok", tool: "run_command", input: { command: "pnpm --dir apps/nsh exec nsh test test/conversation/ConversationSurface.test.tsx" }, output: "PASS (1 passed)" },
    },
    { globalSeq: 5, oarSeq: 5, sessionId: "s-worker-1", runEpoch: 1, kind: "assistant", at: ago(85_000), payload: { text: workerMarkdownReply } },
    { globalSeq: 6, oarSeq: 6, sessionId: "s-worker-1", runEpoch: 1, kind: "user", at: ago(65_000), payload: { text: "Run scroll-edge verification and keep the follow-up steer queued." } },
    { globalSeq: 7, oarSeq: 7, sessionId: "s-worker-1", runEpoch: 1, kind: "thinking", at: ago(55_000), payload: { text: "Streaming final verification pass over multi-screen Worker transcript layout." } },
    {
      globalSeq: 8, oarSeq: 8, sessionId: "s-worker-1", runEpoch: 1, kind: "tool", at: ago(50_000),
      payload: { callId: "w-tool-3", stage: "running", tool: "mcp_call_tool", input: { name: "connector_github__list_issues", arguments: { state: "open" } } },
    },
    { globalSeq: 9, oarSeq: 9, sessionId: "s-worker-1", runEpoch: 1, kind: "assistant", at: ago(45_000), payload: { text: "ConversationSurface rendered cleanly for Worker mode with rich timeline states." } },
  ];

  const pendingQuestion = {
    id: "q-rich-approval-1",
    todoId: "t1",
    sessionId: "s-worker-1",
    conversationId: "c1",
    command: "pnpm --dir apps/nsh exec nsh test test/conversation/ConversationSurface.test.tsx",
    questions: [
      {
        header: "Visual gate check",
        question: "Proceed with capturing paired before/after Mac mini screenshots?",
        options: [
          { label: "Approve and capture", description: "Run isolated Mac mini screenshot capture" },
          { label: "Hold for review", description: "Wait before running capture" },
        ],
      },
    ],
    createdAt: ago(25_000),
  };

  const workerQueuedInputs = [
    { id: "steer-q-1", kind: "steer", text: "After approval, verify scroll edge fade at mid-scroll.", createdAt: ago(20_000) },
  ];

  const network = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [{ id: "p1", name: "cairn", path: "/tmp/cairn", archivedAt: null }],
        chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
        todos: [
          {
            id: "t1",
            teamId: "team-demo",
            projectId: "p1",
            title: "Unify transcript surface",
            phase: "in_progress",
            oarSessionId: "s-worker-1",
            originConversationId: "c1",
            pendingQuestion,
            createdAt: ago(100_000),
            updatedAt: ago(10_000),
          },
        ],
        pendingQuestions: [pendingQuestion],
        machines: [],
        modelSources: { sources: [] },
      },
    },
    "GET *conversations/c1/messages*": { status: 200, body: { messages: coordinatorMessages } },
    "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
    "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *oar/sessions/s-worker-1/records*": {
      status: 200,
      body: { session: { id: "s-worker-1", status: "running", queuedInputs: workerQueuedInputs }, records: workerRecords, hasEarlier: false },
    },
    "GET *todos/t1/artifacts*": { status: 200, body: { artifacts: [] } },
  };

  return { now, coordinatorMessages, workerRecords, pendingQuestion, workerQueuedInputs, network };
}

export const richTimelineFixture = createRichTimelineFixture();
