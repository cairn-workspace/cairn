import { expect, test, type StubResponse } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { open } from "../open-app";

const VIEWPORT_WIDTH = 1280;

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
  todos: [
    {
      id: "t1",
      title: "Long thinking and quote layout check",
      projectId: "p1",
      section: "needs_input",
      phase: "running",
      seqNum: 1,
      oarSessionId: "oar-1",
    },
  ],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const rec = (
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
): OarStreamRecord => ({
  sessionId: "oar-1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq * 1000,
  kind,
  payload,
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

test("expanded thinking text and quoted snippet stay within container width without horizontal overflow", async () => {
  const longQuote = `https://example.com/${"very-long-quoted-path-segment-".repeat(8)}end`;
  const longThought = `Analyzing_${"unbreakable_thinking_token_segment_".repeat(12)}complete`;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: VIEWPORT_WIDTH,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-1/records*": {
        status: 200,
        body: {
          records: [
            rec(1, "user", {
              control: "prompt",
              text: `> ${longQuote}\n\nPlease verify this wrapped quote.`,
            }),
            rec(2, "thinking", { text: longThought }),
            rec(3, "assistant", { text: "Checked the layout and confirmed wrapping." }),
            rec(4, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 4,
        },
      },
      "GET *api/oar/sessions/oar-1/events*": sse(),
      "GET *api/teams/*/events*": sse(),
    },
  });

  await app.press("worker-row-t1");
  await app.waitFor("quote-block");
  await app.waitFor("user-bubble");

  if (app.shows("trace-turn")) {
    await app.press("trace-turn");
  }
  await app.waitFor("work-thought-row");
  await app.press("work-thought-row");
  await app.waitFor("work-thought-text");

  const quoteBounds = app.layout("quote-block")!;
  const bubbleBounds = app.layout("user-bubble")!;
  const thoughtBounds = app.layout("work-thought-text")!;

  expect(quoteBounds.x).toBeGreaterThanOrEqual(bubbleBounds.x);
  expect(quoteBounds.x + quoteBounds.width).toBeLessThanOrEqual(
    bubbleBounds.x + bubbleBounds.width,
  );
  expect(bubbleBounds.x).toBeGreaterThanOrEqual(0);
  expect(bubbleBounds.x + bubbleBounds.width).toBeLessThanOrEqual(VIEWPORT_WIDTH);
  expect(thoughtBounds.x).toBeGreaterThanOrEqual(0);
  expect(thoughtBounds.x + thoughtBounds.width).toBeLessThanOrEqual(VIEWPORT_WIDTH);

  await app.screenshot("dist/nsh-screenshots/01-thinking-and-quote-wrap.png").catch(() => undefined);
});
