const FAILURE_WINDOW_MS = 600_000;
const PEER_FAILURE_CAP = 10;
const TOTAL_FAILURE_CAP = 100;

export interface PasswordAttempts {
  blocked(peer: string, now: number): boolean;
  fail(peer: string, now: number): void;
  clear(peer: string): void;
}

export function createPasswordAttempts(): PasswordAttempts {
  const failures = new Map<string, number[]>();
  const fresh = (peer: string, now: number): number[] => {
    const kept = (failures.get(peer) ?? []).filter((at) => at > now - FAILURE_WINDOW_MS);
    if (kept.length === 0) failures.delete(peer);
    else failures.set(peer, kept);
    return kept;
  };
  const total = (now: number): number => {
    let count = 0;
    for (const peer of [...failures.keys()]) count += fresh(peer, now).length;
    return count;
  };
  return {
    blocked: (peer, now) =>
      fresh(peer, now).length >= PEER_FAILURE_CAP || total(now) >= TOTAL_FAILURE_CAP,
    fail: (peer, now) => {
      failures.set(peer, [...fresh(peer, now), now]);
    },
    clear: (peer) => {
      failures.delete(peer);
    },
  };
}
