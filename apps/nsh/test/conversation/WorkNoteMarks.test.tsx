import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

test("a note between two tool calls is read as Markdown, without its marks", async () => {
  const fixture = createRichTimelineFixture();
  const at = (i: number) => fixture.now - 90_000 + i * 1_000;
  const record = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
    globalSeq,
    oarSeq: globalSeq,
    sessionId: "s-worker-1",
    runEpoch: 1,
    kind,
    at: at(globalSeq),
    payload,
  });
  const tool = (callId: string, path: string) => ({ callId, stage: "ended", result: "ok", tool: "read_file", input: { path }, output: "ok" });
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...fixture.network,
      "GET *oar/sessions/s-worker-1/records*": {
        status: 200,
        body: {
          session: { id: "s-worker-1", status: "running", queuedInputs: [] },
          records: [
            record(1, "user", { text: "Find the cause." }),
            record(2, "tool", tool("a", "one.ts")),
            record(3, "assistant", { text: "The cause is <mark>the stale cache</mark> in **one.ts**." }),
            record(4, "tool", tool("b", "two.ts")),
          ],
          hasEarlier: false,
        },
      },
    },
  });
  await app.press("worker-row-t1");
  await app.waitFor("trace-turn");
  await app.press("trace-turn");
  await app.waitFor("text:The cause is the stale cache in one.ts.");
  await app.wait(300);
  expect(app.shows("marker")).toBe(false);
});
