import { describe, expect, test } from 'vitest';
import {
  collectCoordinatorTurnFailure,
  formatCoordinatorTurnIncompleteReason,
  mergeCoordinatorToolCalls,
  NATIVE_ACP_TOOL_CALL_ID_PREFIX,
} from './observed-calls.js';

describe('mergeCoordinatorToolCalls', () => {
  test('always includes native audit cards alongside non-empty observedMcpCalls', () => {
    const mcp = [{ name: 'list_tasks', arguments: {} }];
    const native = [
      { name: 'Write', arguments: { file_path: 'direct-note.txt' }, isError: true as const },
    ];
    const merged = mergeCoordinatorToolCalls(mcp, undefined, [], native);
    expect(merged).toEqual([...mcp, ...native]);
    expect(mcp).toHaveLength(1);
    expect(native).toHaveLength(1);
  });

  test('falls back to laneCalls or rowMcpCalls when observedMcpCalls is empty, keeping native calls', () => {
    const lane = [{ name: 'lane_mcp', arguments: { a: 1 } }];
    const row = [{ name: 'row_mcp', arguments: { b: 2 } }];
    const native = [{ name: 'Bash', arguments: { command: 'echo ok' } }];
    expect(mergeCoordinatorToolCalls([], lane, row, native)).toEqual([...lane, ...native]);
    expect(mergeCoordinatorToolCalls([], undefined, row, native)).toEqual([...row, ...native]);
  });

  test('preserves prior fallback behavior when rowNativeCalls is empty', () => {
    const mcp = [{ name: 'steer_task', arguments: { todoId: 't1' } }];
    const lane = [{ name: 'lane_mcp', arguments: {} }];
    const row = [{ name: 'row_mcp', arguments: {} }];
    expect(mergeCoordinatorToolCalls(mcp, lane, row, [])).toEqual(mcp);
    expect(mergeCoordinatorToolCalls([], lane, row, [])).toEqual(lane);
    expect(mergeCoordinatorToolCalls([], undefined, row, [])).toEqual(row);
  });

  test('uses the persisted native tool audit call-id prefix', () => {
    expect(NATIVE_ACP_TOOL_CALL_ID_PREFIX).toBe('native-acp-');
    expect(`${NATIVE_ACP_TOOL_CALL_ID_PREFIX}toolu_01abc`.startsWith('native-acp-')).toBe(true);
  });
});

describe('coordinator turn failure classification', () => {
  test('captures error text from coordinator turn failed logs', () => {
    expect(
      collectCoordinatorTurnFailure('coordinator turn failed', {
        error: 'Coordinator runtime acp is unavailable: not_found',
      }),
    ).toBe('Coordinator runtime acp is unavailable: not_found');
    expect(collectCoordinatorTurnFailure('coordinator turn failed', {})).toBe(
      'coordinator turn failed',
    );
  });

  test('ignores unrelated warnings or tool logs so model behavior failures stay graded', () => {
    expect(collectCoordinatorTurnFailure('tool call failed', { error: 'bad arg' })).toBeNull();
    expect(collectCoordinatorTurnFailure('turn completed', { error: 'none' })).toBeNull();
    expect(formatCoordinatorTurnIncompleteReason([])).toBeUndefined();
    expect(formatCoordinatorTurnIncompleteReason(['x'.repeat(200)])).toHaveLength(
      'coordinator_turn_failed:'.length + 140,
    );
  });
});
