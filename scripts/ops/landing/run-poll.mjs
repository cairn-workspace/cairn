export const RUN_POLL_SECONDS = 10;
export const RUN_READ_FAILURES_MAX = 12;

export function pollRunToCompletion({
  readStatus,
  sleep,
  log = () => {},
  pollSeconds = RUN_POLL_SECONDS,
  maxReadFailures = RUN_READ_FAILURES_MAX,
}) {
  let failures = 0;
  for (;;) {
    const state = readStatus();
    if (state === null) {
      failures += 1;
      if (failures >= maxReadFailures) return null;
    } else {
      failures = 0;
      if (state.status === 'completed') return state;
      log(`[ci-run] run is ${state.status ?? 'unknown'}; checking again in ${pollSeconds}s`);
    }
    sleep(pollSeconds);
  }
}
