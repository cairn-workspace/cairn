import { expect, test } from "nsh/test";
import { formatOwnBrowserSetup, OWN_BROWSER_TOOL } from "../../../packages/shared/src/protocol/own-browser";
import type { CairnMessage } from "../src/api/types";
import {
  latestOwnBrowserSetup,
  ownBrowserSetupCallOf,
  ownBrowserSetupCopy,
  ownBrowserStepCheckMessage,
} from "../src/lib/own-browser-setup";
import { extractMessageWorkSteps } from "../src/lib/work-trace";

function browserCallMessage(id: string, result: string, endedAt = 1_700_000_000_000): CairnMessage {
  return {
    id,
    role: "assistant",
    content: {
      kind: "toolcall",
      call: {
        name: OWN_BROWSER_TOOL,
        arguments: { commands: "tab list" },
        startedAt: endedAt - 100,
        endedAt,
        result,
      },
    },
    createdAt: endedAt,
  };
}

test("latestOwnBrowserSetup tracks not-connected, pairing, and paused states and collapses after success", () => {
  const notConnected = browserCallMessage("m-1", formatOwnBrowserSetup({ state: "not-connected" }), 1_000);
  expect(ownBrowserSetupCallOf(notConnected.content)).toEqual({
    finished: true,
    setup: { state: "not-connected" },
  });
  expect(latestOwnBrowserSetup([notConnected])).toEqual({
    id: "m-1",
    setup: { state: "not-connected" },
  });
  expect(extractMessageWorkSteps(notConnected)).toEqual([]);

  const pairing = browserCallMessage("m-2", formatOwnBrowserSetup({ state: "pairing", code: "482 910" }), 2_000);
  expect(latestOwnBrowserSetup([notConnected, pairing])).toEqual({
    id: "m-2",
    setup: { state: "pairing", code: "482 910" },
  });

  const paused = browserCallMessage("m-3", formatOwnBrowserSetup({ state: "paused" }), 3_000);
  expect(latestOwnBrowserSetup([notConnected, pairing, paused])).toEqual({
    id: "m-3",
    setup: { state: "paused" },
  });

  const succeeded = browserCallMessage("m-4", "✓ tab list\n[1] GitHub", 4_000);
  expect(latestOwnBrowserSetup([notConnected, pairing, paused, succeeded])).toBeNull();
});

test("ownBrowserSetupCopy and ownBrowserStepCheckMessage provide actionable step labels and failure checks", () => {
  const step1 = ownBrowserSetupCopy({ state: "not-connected" });
  expect(step1.primaryKind).toBe("install");
  expect(step1.code).toBeNull();
  expect(step1.title.length).toBeGreaterThan(0);
  expect(step1.detail.length).toBeGreaterThan(0);

  const step2 = ownBrowserSetupCopy({ state: "pairing", code: "482 910" });
  expect(step2.primaryKind).toBe("continue");
  expect(step2.code).toBe("482 910");

  const paused = ownBrowserSetupCopy({ state: "paused" });
  expect(paused.primaryKind).toBe("continue");
  expect(paused.code).toBeNull();

  expect(ownBrowserStepCheckMessage({ state: "not-connected" })).toContain("Chrome");
  expect(ownBrowserStepCheckMessage({ state: "pairing", code: "482 910" })).toContain("Allow");
  expect(ownBrowserStepCheckMessage({ state: "paused" })).toContain("Resume");
});
