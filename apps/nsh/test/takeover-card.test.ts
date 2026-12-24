import { expect, test } from "nsh/test";
import { TAKEOVER_HANDED_BACK } from "../../../packages/shared/src/protocol/computer-tool-constants";
import type { CairnMessage } from "../src/api/types";
import { isPureSystemNoise } from "../src/lib/format";
import {
  takeoverCardOf,
  takeoverMinutesLeft,
  takeoverReceipt,
  takeoverTargetTitle,
} from "../src/lib/takeover-card";
import { extractMessageWorkSteps } from "../src/lib/work-trace";

test("takeoverCardOf extracts waiting, handed-back, and not-done cards and suppresses raw work steps", () => {
  const waitingMsg: CairnMessage = {
    id: "m-wait",
    role: "assistant",
    content: {
      kind: "toolcall",
      call: {
        name: "request_takeover",
        arguments: { reason: "登录 GitHub" },
        startedAt: 1_700_000_000_000,
      },
    },
    createdAt: 1_700_000_000_000,
  };
  expect(takeoverCardOf(waitingMsg.content, waitingMsg.id)).toEqual({
    id: "m-wait",
    reason: "登录 GitHub",
    startedAt: 1_700_000_000_000,
    endedAt: null,
    outcome: "waiting",
  });
  expect(isPureSystemNoise(waitingMsg)).toBe(false);
  expect(extractMessageWorkSteps(waitingMsg)).toEqual([]);

  const handedBack = takeoverCardOf(
    {
      kind: "toolcall",
      call: {
        name: "request_takeover",
        arguments: { reason: "登录 GitHub" },
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_120_000,
        result: TAKEOVER_HANDED_BACK,
      },
    },
    "m-done",
  );
  expect(handedBack?.outcome).toBe("handed-back");
  expect(takeoverReceipt(handedBack!).title).toContain("已交还");
  expect(takeoverReceipt(handedBack!).retryable).toBe(false);

  const timedOut = takeoverCardOf(
    {
      kind: "toolcall",
      call: {
        name: "request_takeover",
        arguments: { reason: "登录 GitHub" },
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_900_000,
        result: "timed out",
      },
    },
    "m-timeout",
  );
  expect(timedOut?.outcome).toBe("not-done");
  expect(takeoverReceipt(timedOut!).title).toBe("没有完成");
  expect(takeoverReceipt(timedOut!).detail).toContain("可以再来一次");
  expect(takeoverReceipt(timedOut!).retryable).toBe(true);
});

test("takeoverMinutesLeft and takeoverTargetTitle format countdown and labels", () => {
  expect(takeoverMinutesLeft(10_000, 10_000)).toBe(15);
  expect(takeoverMinutesLeft(10_000, 10_000 + 20 * 60_000)).toBe(0);
  expect(
    takeoverTargetTitle({
      id: "b-1",
      kind: "browser",
      scopeKey: "browser:m-1",
      state: "running",
      machine: { id: "m-1", name: "Studio Mac", online: true },
      controlHolder: "none",
      handoffReason: "login",
      activity: null,
    }),
  ).toBe("Studio Mac · 浏览器");
});
