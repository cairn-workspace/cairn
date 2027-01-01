import { MACHINE_API_ROUTES, TOOL_NAMES } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  createWorkerHistoryHostTools,
  type WorkerHistoryPostTransport,
} from '../src/engine/cli-worker-history-tools.js';

describe('cli-worker-history-tools', () => {
  it('registers read-only alwaysLoad search_history and read_history tools', () => {
    const transport: WorkerHistoryPostTransport = {
      post: async <T>() => ({}) as T,
    };
    const tools = createWorkerHistoryHostTools(transport, () => ({
      sessionId: 'sess-1',
      runEpoch: 1,
    }));
    expect(tools.map((t) => t.name)).toEqual([TOOL_NAMES.searchHistory, TOOL_NAMES.readHistory]);
    for (const tool of tools) {
      expect(tool.alwaysLoad).toBe(true);
      expect(tool.annotations).toEqual({ readOnlyHint: true });
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('validates search_history query and forwards trimmed args with live session binding', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    let epoch = 1;
    const transport: WorkerHistoryPostTransport = {
      post: async <T>(path: string, body: unknown) => {
        calls.push({ path, body });
        return { hits: [{ seq: 4 }] } as T;
      },
    };
    const tools = createWorkerHistoryHostTools(transport, () => ({
      sessionId: 'sess-42',
      runEpoch: epoch,
    }));
    const searchTool = tools[0];
    if (!searchTool) throw new Error('missing search tool');

    await expect(searchTool.invoke({ query: '   ' })).rejects.toThrow(
      'search_history requires a non-empty query',
    );
    await expect(searchTool.invoke({ query: 123 })).rejects.toThrow(
      'search_history requires a non-empty query',
    );

    epoch = 3;
    const out = await searchTool.invoke({
      query: '  timeout error  ',
      limit: 10,
      beforeSeq: 25,
      kinds: ['tool', 'error'],
    });
    expect(JSON.parse(String(out))).toEqual({ hits: [{ seq: 4 }] });
    expect(calls).toEqual([
      {
        path: MACHINE_API_ROUTES.oarHistorySearch,
        body: {
          sessionId: 'sess-42',
          runEpoch: 3,
          query: 'timeout error',
          limit: 10,
          beforeSeq: 25,
          kinds: ['tool', 'error'],
        },
      },
    ]);
  });

  it('validates read_history selectors and forwards pagination fields', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const transport: WorkerHistoryPostTransport = {
      post: async <T>(path: string, body: unknown) => {
        calls.push({ path, body });
        return { entries: [{ seq: 4, text: 'hello' }] } as T;
      },
    };
    const tools = createWorkerHistoryHostTools(transport, () => ({
      sessionId: 'sess-99',
      runEpoch: 2,
    }));
    const readTool = tools[1];
    if (!readTool) throw new Error('missing read tool');

    await expect(readTool.invoke({})).rejects.toThrow('read_history requires seqs or beforeSeq');
    await expect(readTool.invoke({ seqs: 'not-array', beforeSeq: '10' })).rejects.toThrow(
      'read_history requires seqs or beforeSeq',
    );

    const bySeqs = await readTool.invoke({ seqs: [4, 5], offset: 10, maxChars: 500 });
    expect(JSON.parse(String(bySeqs))).toEqual({ entries: [{ seq: 4, text: 'hello' }] });

    const byBefore = await readTool.invoke({ beforeSeq: 20, limit: 5 });
    expect(JSON.parse(String(byBefore))).toEqual({ entries: [{ seq: 4, text: 'hello' }] });

    expect(calls).toEqual([
      {
        path: MACHINE_API_ROUTES.oarHistoryRead,
        body: {
          sessionId: 'sess-99',
          runEpoch: 2,
          seqs: [4, 5],
          offset: 10,
          maxChars: 500,
        },
      },
      {
        path: MACHINE_API_ROUTES.oarHistoryRead,
        body: {
          sessionId: 'sess-99',
          runEpoch: 2,
          beforeSeq: 20,
          limit: 5,
        },
      },
    ]);
  });
});
