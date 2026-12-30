import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import {
  OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
} from "../../../../packages/shared/src/protocol/stream";
import type { OarStreamRecord } from "../../src/api/types";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";
import { clearFullStepCache, stepTruncationSummary } from "../../src/lib/step-full-text";
import { applyFullToolRecords, groupOarRecords } from "../../src/lib/work-trace";

const SHOT_DIR = "dist/nsh-screenshots";

const todo = (id: string, oarSessionId: string, title: string) => ({
  id,
  title,
  projectId: "p1",
  section: "needs_input",
  phase: "running",
  seqNum: 1,
  oarSessionId,
});

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
  todos: [todo("t1", "oar-1", "Long tool output inspection")],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const rec = (
  sessionId: string,
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
): OarStreamRecord => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq * 1000,
  kind,
  payload,
});

type Rec = ReturnType<typeof rec>;

const page = (...records: Rec[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records[records.length - 1]?.globalSeq ?? 0 },
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const start = (network: Record<string, Route>) =>
  open("../../App.tsx", {
    platform: "macos",
    localeSettings: { languages: ["en-US"] },
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...network,
    },
  });

test("groupOarRecords tracks truncation metadata and applyFullToolRecords restores full content", () => {
  const truncatedPreview = `${"A".repeat(2048)}…`;
  const fullOutput = `${"A".repeat(2048)}__FULL_TAIL_MARKER__${"B".repeat(500)}`;
  const items = groupOarRecords([
    rec("oar-1", 1, "tool", {
      callId: "c1",
      tool: "bash",
      stage: "started",
      input: { command: "cat build.log" },
    }),
    rec("oar-1", 2, "tool", {
      callId: "c1",
      tool: "bash",
      stage: "ended",
      result: "ok",
      output: truncatedPreview,
      [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
      [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: 38000,
    }),
  ]);
  const step = items[0]?.steps?.[0];
  expect(step).toBeDefined();
  expect(step?.truncatedRecords).toEqual([
    { sessionId: "oar-1", globalSeq: 2, originalChars: 38000, hasOutput: true },
  ]);
  expect(stepTruncationSummary(step!, "cat build.log", truncatedPreview)).toEqual({
    shownChars: 2048,
    originalChars: 38000,
  });
  const restored = applyFullToolRecords(step!, [
    rec("oar-1", 2, "tool", {
      callId: "c1",
      tool: "bash",
      stage: "ended",
      result: "ok",
      output: fullOutput,
    }),
  ]);
  expect(restored.truncatedRecords).toBeUndefined();
  expect(restored.command).toBe("cat build.log");
  expect(restored.detail).toBe(fullOutput);
});

test("truncated Worker step shows missing chars, loads full text in place, and copies full text", async () => {
  clearFullStepCache();
  const truncatedOutput = `${"line-out ".repeat(228).slice(0, 2048)}…`;
  const fullOutput = `${"line-out ".repeat(228).slice(0, 2048)}\nEND_OF_FULL_OUTPUT_38000`;
  const truncatedInput = `${"arg-in ".repeat(293).slice(0, 2048)}…`;
  const fullInput = `${"arg-in ".repeat(293).slice(0, 2048)} END_OF_FULL_INPUT_12000`;
  const fetchedSeqs: number[] = [];

  const app = await start({
    "GET *api/oar/sessions/oar-1/records/3": () => {
      fetchedSeqs.push(3);
      return {
        status: 200,
        body: {
          record: rec("oar-1", 3, "tool", {
            callId: "c-out",
            tool: "bash",
            stage: "ended",
            result: "ok",
            output: fullOutput,
          }),
        },
      };
    },
    "GET *api/oar/sessions/oar-1/records/4": () => {
      fetchedSeqs.push(4);
      return {
        status: 200,
        body: {
          record: rec("oar-1", 4, "tool", {
            callId: "c-in",
            tool: "bash",
            stage: "ended",
            result: "ok",
            input: { command: fullInput },
            output: "ok",
          }),
        },
      };
    },
    "GET *api/oar/sessions/oar-1/records*": page(
      rec("oar-1", 1, "user", { control: "prompt", text: "Inspect build output" }),
      rec("oar-1", 2, "tool", {
        callId: "c-out",
        tool: "bash",
        stage: "started",
        input: { command: "cat build.log" },
      }),
      rec("oar-1", 3, "tool", {
        callId: "c-out",
        tool: "bash",
        stage: "ended",
        result: "ok",
        output: truncatedOutput,
        [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
        [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: 38000,
      }),
      rec("oar-1", 4, "tool", {
        callId: "c-in",
        tool: "bash",
        stage: "ended",
        result: "ok",
        input: { command: truncatedInput },
        output: "ok",
        [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
        [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: 12000,
      }),
      rec("oar-1", 5, "assistant", { text: "Done." }),
      rec("oar-1", 6, "lifecycle", { event: "turn_ended" }),
    ),
    "GET *api/oar/sessions/oar-1/events*": sse(),
  });

  await app.press("worker-row-t1");
  await app.press("trace-turn");
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-step-truncation");
  expect(app.texts().join(" ")).toContain("Showing 900 of 38,000 characters");
  await app.screenshot(`${SHOT_DIR}/work-step-truncated.png`).catch(() => undefined);

  await app.press("load-full-step");
  await app.waitUntil(() => !app.shows("work-step-truncation"));
  expect(fetchedSeqs).toContain(3);
  expect(app.texts().join(" ")).toContain("END_OF_FULL_OUTPUT_38000");
  await app.screenshot(`${SHOT_DIR}/work-step-loaded-full.png`).catch(() => undefined);

  await app.press("copy-step-output");
  await app.waitFor("copy-step-output-done");
  expect(app.clipboard()).toBe(fullOutput);

  await app.press("work-tool-row >> nth=0");
  await app.waitUntil(() => !app.shows("work-tool-card"));
  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-step-truncation");
  expect(app.texts().join(" ")).toContain("12,000");

  await app.press("copy-step-input");
  await app.waitFor("copy-step-input-done");
  expect(fetchedSeqs).toContain(4);
  expect(app.clipboard()).toBe(fullInput);
  await app.waitUntil(() => !app.shows("work-step-truncation"));
});

test("WorkTrace surfaces persistent InlineErrorSlot on load-full failure and recovers on Retry (#7613)", async () => {
  clearFullStepCache();
  const fullOutput = `${"line\n".repeat(400)}RECOVERED_FULL_OUTPUT`;
  const truncatedOutput = `${fullOutput.slice(0, 900)}...`;
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/oar/sessions/oar-1/records/3": (): StubResponse => {
        attempts += 1;
        if (attempts === 1) return { status: 500, body: { error: "temporary storage error" } };
        return {
          status: 200,
          body: {
            record: rec("oar-1", 3, "tool", {
              callId: "c-out",
              tool: "bash",
              stage: "ended",
              result: "ok",
              output: fullOutput,
            }),
          },
        };
      },
      "GET *api/oar/sessions/oar-1/records*": page(
        rec("oar-1", 1, "lifecycle", { event: "turn_started" }),
        rec("oar-1", 2, "tool", {
          callId: "c-out",
          tool: "bash",
          stage: "started",
          input: { command: "cat log.txt" },
        }),
        rec("oar-1", 3, "tool", {
          callId: "c-out",
          tool: "bash",
          stage: "ended",
          result: "ok",
          output: truncatedOutput,
          [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
          [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: 2400,
        }),
        rec("oar-1", 4, "assistant", { text: "Done." }),
        rec("oar-1", 5, "lifecycle", { event: "turn_ended" }),
      ),
      "GET *api/oar/sessions/oar-1/events*": sse(),
    },
  });

  await app.press("worker-row-t1");
  await app.press("trace-turn");
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-step-truncation");

  await assertStableAcrossTransition(
    app,
    { actionButtonTestIds: ["load-full-step"] },
    async () => {
      await app.press("load-full-step");
      await app.waitFor("work-step-load-error");
    },
  );
  expect(attempts).toBe(1);

  await app.press("work-step-load-error-retry");
  await app.waitUntil(() => !app.shows("work-step-truncation"));
  await app.waitUntil(() => !app.shows("work-step-load-error"));
  expect(attempts).toBe(2);
  expect(app.texts().join(" ")).toContain("RECOVERED_FULL_OUTPUT");
});
