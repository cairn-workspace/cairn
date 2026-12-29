import { toolCallRecordSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mergeCoordinatorToolCalls } from '../../../eval/suites/coordinator/observed-calls.js';
import {
  buildNativeToolAuditCard,
  isNativeNonMcpToolCall,
  NATIVE_TOOL_AUDIT_CALL_ID_PREFIX,
} from '../src/services/coordinator/oar-coordinator-supervisor/native-tool-audit.js';

const neverInline = () => false;

describe('native ACP tool audit cards and eval observation', () => {
  test('selects only canonical non-MCP native tool calls (excludes MCP titles, Cairn tools, aggregate bubbles)', () => {
    expect(
      isNativeNonMcpToolCall({
        callId: '2053d74c-1234',
        toolName: 'Write',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(true);
    expect(
      isNativeNonMcpToolCall({
        callId: 'b-uuid',
        toolName: 'Bash',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(true);
    expect(
      isNativeNonMcpToolCall({
        callId: 'm-uuid',
        toolName: 'cairn-coordinator / dispatch_task',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(false);
    expect(
      isNativeNonMcpToolCall({
        callId: 'm-uuid2',
        toolName: 'dispatch_task',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(false);
    expect(
      isNativeNonMcpToolCall({
        callId: 'x-uuid',
        toolName: 'mcp__acp_x__list_tasks',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(false);
    expect(
      isNativeNonMcpToolCall({
        callId: '65185715263442178:abc',
        toolName: '创建并读取文件',
        isInlineQuestionTool: neverInline,
      }),
    ).toBe(false);
    expect(
      isNativeNonMcpToolCall({
        callId: 'q-uuid',
        toolName: 'AskUserQuestion',
        isInlineQuestionTool: (n) => n === 'AskUserQuestion',
      }),
    ).toBe(false);
  });

  test('produces toolCallRecordSchema-valid cards preserving denied isError and parsed arguments', () => {
    const card = buildNativeToolAuditCard({
      id: 'uuid-1',
      name: 'Write',
      arguments: JSON.stringify({ file_path: '/tmp/a.txt', content: 'hello' }),
      inputText: '',
      result: [{ type: 'text', text: 'The client denied permission for this tool call.' }],
      isError: true,
      startAt: 1000.4,
      endAt: 1050.9,
    });
    expect(card.content.call.id).toBe(`${NATIVE_TOOL_AUDIT_CALL_ID_PREFIX}uuid-1`);
    const parsed = toolCallRecordSchema.safeParse(card.content.call);
    expect(parsed.success).toBe(true);
    expect(card.content.call.isError).toBe(true);
    expect(card.content.call.arguments).toEqual({ file_path: '/tmp/a.txt', content: 'hello' });
  });

  test('always includes native calls alongside observedMcpCalls (sibling contrast: MCP dedup kept for rowCalls)', () => {
    const mcpObserved = [{ name: 'dispatch_task', arguments: { title: 't' } }];
    const rowMcp = [{ name: 'cairn-coordinator / dispatch_task', arguments: {} }];
    const native = [{ name: 'Write', arguments: { file_path: '/tmp/a' } }];

    const withObserved = mergeCoordinatorToolCalls(mcpObserved, undefined, rowMcp, native);
    expect(withObserved.map((c) => c.name)).toEqual(['dispatch_task', 'Write']);

    const laneOnly = mergeCoordinatorToolCalls(
      [],
      [{ name: 'steer_task', arguments: {} }],
      rowMcp,
      native,
    );
    expect(laneOnly.map((c) => c.name)).toEqual(['steer_task', 'Write']);

    const rowsOnly = mergeCoordinatorToolCalls([], undefined, rowMcp, native);
    expect(rowsOnly.map((c) => c.name)).toEqual(['cairn-coordinator / dispatch_task', 'Write']);
  });
});
