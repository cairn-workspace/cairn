export const NATIVE_ACP_TOOL_CALL_ID_PREFIX = 'native-acp-';

export interface ObservedCallLike {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export function mergeCoordinatorToolCalls<T extends ObservedCallLike, N extends ObservedCallLike>(
  observedMcpCalls: readonly T[],
  laneCalls: readonly T[] | undefined,
  rowMcpCalls: readonly T[],
  rowNativeCalls: readonly N[],
): Array<T | N> {
  const base = observedMcpCalls.length > 0 ? observedMcpCalls : (laneCalls ?? rowMcpCalls);
  return [...base, ...rowNativeCalls];
}
