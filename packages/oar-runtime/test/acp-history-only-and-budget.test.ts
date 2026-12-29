import { describe, expect, it } from 'vitest';
import { classifyOarFailureClass } from '../src/engine/stream-mapper.js';
import { isSessionMissingRpcError } from '../src/harnesses/acp/wire-helpers.js';
import { startHttpHostToolsBridge } from '../src/mcp/mcp.js';

describe('ACP history-only failure classification and MCP tool-call budget', () => {
  it('classifies history-only / stop_unconfirmed errors as runtime_exited instead of unknown', () => {
    expect(
      classifyOarFailureClass({
        reason:
          'Internal error: Execution could not be confirmed stopped. This session is history-only.',
      }),
    ).toBe('runtime_exited');
    expect(classifyOarFailureClass({ reason: 'stop_unconfirmed' })).toBe('runtime_exited');
    const winCleanup =
      'Descendant cleanup could not be verified: before_cancel windows: timeout (1004 ms); before_cancel windows: timeout (1002 ms); before_cancel windows: timeout (1002 ms)';
    expect(classifyOarFailureClass({ reason: winCleanup })).toBe('runtime_exited');
    expect(isSessionMissingRpcError(new Error(winCleanup))).toBe(true);
  });

  it('returns an MCP error result before hitting a host runtime hard timeout', async () => {
    const bridge = await startHttpHostToolsBridge({
      toolCallBudgetMs: 40,
      tools: [
        {
          name: 'slow_tool',
          description: 'hangs beyond budget',
          inputSchema: { type: 'object', properties: {} },
          invoke: () => new Promise(() => {}),
        },
      ],
    });
    try {
      const server = bridge.server as { url: string; headers?: Record<string, string> };
      const res = await fetch(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(server.headers ?? {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'slow_tool', arguments: {} },
        }),
      });
      const text = await res.text();
      expect(text).toContain('isError');
      expect(text).toContain('runtime tool-call budget');
    } finally {
      await bridge.close();
    }
  });
});
