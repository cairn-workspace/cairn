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
