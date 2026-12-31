import { expect, test } from "nsh/test";
import {
  HOST_RESTART_NOTICE_DELAY_MS,
  isBackendRestartBlockedPastThreshold,
  resolveBackendUpdateNoticeState,
  shouldAutoSwitchBackendSilently,
} from "../src/lib/backend-update-notice";

test("BackendUpdateNotice stays hidden while blocked below 30m threshold and shows warn after 30m", () => {
  expect(HOST_RESTART_NOTICE_DELAY_MS).toBe(30 * 60 * 1000);
  expect(
    resolveBackendUpdateNoticeState({
      restartPendingOnIdle: true,
      noticeVisible: false,
      switchError: null,
    }),
  ).toEqual({ visible: false });

  expect(isBackendRestartBlockedPastThreshold(1_000, 1_000 + HOST_RESTART_NOTICE_DELAY_MS - 1)).toBe(false);
  expect(isBackendRestartBlockedPastThreshold(1_000, 1_000 + HOST_RESTART_NOTICE_DELAY_MS)).toBe(true);

  expect(
    resolveBackendUpdateNoticeState({
      restartPendingOnIdle: true,
      noticeVisible: true,
      switchError: null,
    }),
  ).toEqual({ visible: true, tone: "warn", reason: "blocked-long" });
});

test("BackendUpdateNotice silently switches when in-flight tasks hit 0 and surfaces error only on failure", () => {
  expect(
    shouldAutoSwitchBackendSilently({
      restartPendingOnIdle: true,
      inFlightCount: 2,
      switchingNow: false,
      bridgeActive: true,
    }),
  ).toBe(false);

  expect(
    shouldAutoSwitchBackendSilently({
      restartPendingOnIdle: true,
      inFlightCount: 0,
      switchingNow: false,
      bridgeActive: true,
    }),
  ).toBe(true);

  expect(
    resolveBackendUpdateNoticeState({
      restartPendingOnIdle: false,
      noticeVisible: false,
      switchError: "connection refused",
    }),
  ).toEqual({ visible: true, tone: "error", reason: "switch-failed", error: "connection refused" });
});
