import { describe, expect, test } from 'vitest';
import { normalizeCairnToolName, unwrapCairnToolCall } from '../src/tools/tool-call.js';
import { toolResultValue } from '../src/tools/tool-result.js';

describe('normalizeCairnToolName & unwrapCairnToolCall', () => {
  test.each([
    ['mcp_cairn_save_memory', 'save_memory'],
    ['mcp__cairn__subagent', 'subagent'],
    ['cairn:schedule_todo', 'schedule_todo'],
    ['cairn__create_todo', 'create_todo'],
    ['update_memory (cairn MCP Server)', 'update_memory'],
    ['Calling create_todo from cairn MCP Server', 'create_todo'],
    ['create_todo (cairn) x (cairn)', 'create_todo (cairn) x'],
    ['create_todo', 'create_todo'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeCairnToolName(raw)).toBe(expected);
  });

  test('unwraps mcp_cairn_call_tool into inner tool name and arguments', () => {
    const call = {
      id: 'c1',
      name: 'mcp_cairn_call_tool',
      arguments: {
        name: 'update_memory',
        arguments: { scope: 'team', file: 'MEMORY.md', content: '- rule' },
      },
    };
    expect(unwrapCairnToolCall(call)).toEqual({
      id: 'c1',
      name: 'update_memory',
      arguments: { scope: 'team', file: 'MEMORY.md', content: '- rule' },
    });
  });

  test('unwraps mcp__cairn__call_tool into inner create_todo call', () => {
    const call = {
      id: 'c2',
      name: 'mcp__cairn__call_tool',
      arguments: {
        name: 'create_todo',
        arguments: { projectId: 'p1', title: 'Task' },
      },
    };
    expect(unwrapCairnToolCall(call)).toEqual({
      id: 'c2',
      name: 'create_todo',
      arguments: { projectId: 'p1', title: 'Task' },
    });
  });

  test('unwraps bare call_tool with stringified JSON arguments', () => {
    const call = {
      id: 'c3',
      name: 'call_tool',
      arguments: {
        name: 'save_memory',
        arguments: JSON.stringify({ file: 'rules.md', content: 'x' }),
      },
    };
    expect(unwrapCairnToolCall(call)).toEqual({
      id: 'c3',
      name: 'save_memory',
      arguments: { file: 'rules.md', content: 'x' },
    });
  });

  test('recursively unwraps call_mcp_tool on cairn into nested call_tool target', () => {
    const call = {
      id: 'c4',
      name: 'call_mcp_tool',
      arguments: {
        ServerName: 'cairn',
        ToolName: 'call_tool',
        Arguments: {
          name: 'save_memory',
          arguments: { file: 'a.md', content: 'b' },
        },
      },
    };
    expect(unwrapCairnToolCall(call)).toEqual({
      id: 'c4',
      name: 'save_memory',
      arguments: { file: 'a.md', content: 'b' },
    });
  });

  test('does not unwrap call_mcp_tool for non-cairn servers', () => {
    const call = {
      id: 'c5',
      name: 'call_mcp_tool',
      arguments: {
        ServerName: 'github',
        ToolName: 'create_issue',
        Arguments: { title: 'x' },
      },
    };
    expect(unwrapCairnToolCall(call)).toBe(call);
  });

  test('toolResultValue decodes MCP CallToolResult envelopes and plain objects', () => {
    expect(
      toolResultValue({
        content: [{ type: 'text', text: '{"id":"mem-1","file":"MEMORY.md","content":"- a"}' }],
      }),
    ).toEqual({ id: 'mem-1', file: 'MEMORY.md', content: '- a' });
    expect(toolResultValue({ id: 'mem-1', file: 'MEMORY.md', content: '- a' })).toEqual({
      id: 'mem-1',
      file: 'MEMORY.md',
      content: '- a',
    });
    expect(
      toolResultValue('{"id":"mem-2"}\n\n<system_reminder>keep quiet</system_reminder>'),
    ).toEqual({ id: 'mem-2' });
  });
});
