export const RUNNER_PROTOCOL_VERSION = 7;
export const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;
export const RUNNER_OUT_OF_WINDOW = 'runner_out_of_window';

export function runnerProtocolOf(
  capabilities: { runnerProtocolVersion?: number } | null | undefined,
): number {
  return capabilities?.runnerProtocolVersion ?? 0;
}

export function runnerOutOfWindow(
  capabilities: { runnerProtocolVersion?: number } | null | undefined,
  floor: number,
): boolean {
  return runnerProtocolOf(capabilities) < floor;
}

export function runnerNeedsUpdate(
  capabilities: { runnerProtocolVersion?: number } | null | undefined,
): boolean {
  return capabilities != null && runnerProtocolOf(capabilities) < RUNNER_PROTOCOL_VERSION;
}
