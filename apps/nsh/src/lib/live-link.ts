export const RECHECK_AFTER_MS = 2000;

export function createLiveLink(recheck: () => void) {
  let up = false;
  let missed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const forget = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return {
    status(connected: boolean) {
      if (connected === up) return;
      up = connected;
      forget();
      if (!connected) {
        missed = true;
        timer = setTimeout(recheck, RECHECK_AFTER_MS);
      } else if (missed) {
        missed = false;
        recheck();
      }
    },
    close: forget,
  };
}
