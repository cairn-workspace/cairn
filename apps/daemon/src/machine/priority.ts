import { setPriority } from 'node:os';

export const RUNNER_NICE = 10;

export function yieldToServer(
  setNice: (pid: number, priority: number) => void = setPriority,
): void {
  try {
    setNice(0, RUNNER_NICE);
  } catch {
    void 0;
  }
}
