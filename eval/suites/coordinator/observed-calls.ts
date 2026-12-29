export const NATIVE_ACP_TOOL_CALL_ID_PREFIX = 'native-acp-';

export interface ObservedCallLike {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export function mergeCoordinatorToolCalls<
  T extends ObservedCallLike,
  L extends ObservedCallLike,
  R extends ObservedCallLike,
  N extends ObservedCallLike,
>(
  observedMcpCalls: readonly T[],
  laneCalls: readonly L[] | undefined,
  rowMcpCalls: readonly R[],
  rowNativeCalls: readonly N[],
): Array<T | L | R | N> {
  const base: readonly (T | L | R)[] =
    observedMcpCalls.length > 0 ? observedMcpCalls : (laneCalls ?? rowMcpCalls);
  return [...base, ...rowNativeCalls];
}

export const COORDINATOR_TURN_FAILED_MESSAGE = 'coordinator turn failed';

export function collectCoordinatorTurnFailure(message: string, payload: unknown): string | null {
  if (message !== COORDINATOR_TURN_FAILED_MESSAGE) return null;
  if (payload !== null && typeof payload === 'object' && 'error' in payload) {
    const err = payload.error;
    if (typeof err === 'string' && err.trim() !== '') return err.trim();
  }
  return COORDINATOR_TURN_FAILED_MESSAGE;
}

export function formatCoordinatorTurnIncompleteReason(
  errors: readonly string[],
): string | undefined {
  const first = errors[0];
  return first === undefined ? undefined : `coordinator_turn_failed:${first.slice(0, 140)}`;
}
