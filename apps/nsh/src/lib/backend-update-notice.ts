export const HOST_RESTART_NOTICE_DELAY_MS = 30 * 60 * 1000;

export type BackendUpdateNoticeViewState =
  | { visible: false }
  | { visible: true; tone: "warn"; reason: "blocked-long" }
  | { visible: true; tone: "error"; reason: "switch-failed"; error: string };

export function resolveBackendUpdateNoticeState(input: {
  restartPendingOnIdle: boolean;
  noticeVisible: boolean;
  switchError: string | null;
}): BackendUpdateNoticeViewState {
  if (input.switchError) {
    return { visible: true, tone: "error", reason: "switch-failed", error: input.switchError };
  }
  if (input.restartPendingOnIdle && input.noticeVisible) {
    return { visible: true, tone: "warn", reason: "blocked-long" };
  }
  return { visible: false };
}

export function shouldAutoSwitchBackendSilently(input: {
  restartPendingOnIdle: boolean;
  inFlightCount: number;
  switchingNow: boolean;
  bridgeActive: boolean;
}): boolean {
  return (
    input.restartPendingOnIdle &&
    input.inFlightCount <= 0 &&
    !input.switchingNow &&
    input.bridgeActive
  );
}

export function isBackendRestartBlockedPastThreshold(
  blockedSinceMs: number | null,
  nowMs: number,
  thresholdMs = HOST_RESTART_NOTICE_DELAY_MS,
): boolean {
  return blockedSinceMs !== null && nowMs - blockedSinceMs >= thresholdMs;
}
