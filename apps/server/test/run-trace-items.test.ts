import type { RunTraceItem } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  assistantItems,
  failureOf,
  fieldText,
  nestedText,
  relayCalls,
  statusTextOf,
  toolItem,
  withPreviewBudget,
} from '../src/services/oar/run-trace-items.js';

describe('run-trace-items', () => {
  test('withPreviewBudget keeps small tools, drops oversized result, and drops oversized arguments', () => {
    const small: RunTraceItem = {
      kind: 'tool',
      id: 't1',
      at: 1,
      name: 'read',
      arguments: { path: 'a.ts' },
      result: 'ok',
      isError: false,
      endedAt: 2,
      truncated: false,
    };
    const bigResult: RunTraceItem = {
      kind: 'tool',
      id: 't2',
      at: 3,
      name: 'read',
      arguments: { path: 'b.ts' },
      result: 'x'.repeat(140_000),
      isError: false,
      endedAt: 4,
      truncated: false,
    };
    const bigArgs: RunTraceItem = {
      kind: 'tool',
      id: 't3',
      at: 5,
      name: 'write',
      arguments: { content: 'y'.repeat(140_000) },
      result: 'ok',
      isError: false,
      endedAt: 6,
      truncated: false,
    };
    const note: RunTraceItem = { kind: 'note', id: 'n1', at: 7, text: 'hello' };

    const out = withPreviewBudget([small, bigResult, bigArgs, note]);
    expect(out[0]).toEqual(small);
    expect(out[1]).toEqual({ ...bigResult, result: null, truncated: true });
    expect(out[2]).toEqual({ ...bigArgs, arguments: null, result: null, truncated: true });
    expect(out[3]).toEqual(note);
  });

  test('relayCalls pairs wrapper tool calls with direct calls by tool name, timing, and arguments', () => {
    const directRow = {
      id: 'direct-1',
      role: 'assistant',
      createdAt: 100,
      content: {
        kind: 'toolcall',
        call: {
          name: 'read_file',
          arguments: { path: '/a.ts' },
          result: 'contents',
          startedAt: 105,
          endedAt: 115,
        },
      },
    };
    const wrapperRow = {
      id: 'wrap-1',
      role: 'assistant',
      createdAt: 100,
      content: {
        kind: 'toolcall',
        call: {
          name: 'read_file',
          arguments: null,
          result: '入参\n{"path":"/a.ts"}\n出参\ncontents',
          startedAt: 100,
          endedAt: 120,
        },
      },
    };
    const outsideWindow = {
      id: 'wrap-2',
      role: 'assistant',
      createdAt: 200,
      content: {
        kind: 'toolcall',
        call: {
          name: 'read_file',
          arguments: null,
          result: '入参\n{"path":"/a.ts"}\n出参\ncontents',
          startedAt: 200,
          endedAt: 210,
        },
      },
    };
    const unpaired = {
      id: 'wrap-3',
      role: 'assistant',
      createdAt: 300,
      content: {
        kind: 'toolcall',
        call: {
          name: 'read_file',
          arguments: null,
          result: '入参\n{not-json}\n出参\nok',
          startedAt: 100,
          endedAt: 120,
        },
      },
    };

    const paired = relayCalls([directRow, wrapperRow, outsideWindow, unpaired]);
    expect(paired.has('wrap-1')).toBe(true);
    expect(paired.has('wrap-2')).toBe(false);
    expect(paired.has('wrap-3')).toBe(false);
    expect(paired.has('direct-1')).toBe(false);
  });

  test('toolItem and assistantItems normalize tool calls, text blocks, thinking blocks, and errors', () => {
    expect(
      toolItem(
        {
          id: 'skip-1',
          role: 'assistant',
          createdAt: 10,
          content: {
            kind: 'toolcall',
            call: { name: '工具执行完成', arguments: {}, result: 'ok' },
          },
        },
        true,
      ),
    ).toBeNull();

    const parsedTool = toolItem(
      {
        id: 't1',
        role: 'assistant',
        createdAt: 10,
        content: {
          kind: 'toolcall',
          call: {
            name: 'bash',
            arguments: { cmd: 'ls' },
            result: 'err',
            isError: true,
            startedAt: 11,
            endedAt: 12,
          },
        },
      },
      false,
    );
    expect(parsedTool).toMatchObject({
      kind: 'tool',
      id: 't1',
      at: 11,
      endedAt: 12,
      name: 'bash',
      isError: true,
    });

    const blocks = assistantItems(
      {
        id: 'm1',
        role: 'assistant',
        createdAt: 20,
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'done' },
        ],
      },
      false,
    );
    expect(blocks).toEqual([
      { kind: 'thinking', id: 'm1#0', at: 20, text: 'hmm' },
      { kind: 'reply', id: 'm1#1', at: 20, text: 'done' },
    ]);

    expect(
      failureOf([parsedTool as RunTraceItem, { kind: 'error', id: 'e1', at: 13, text: 'boom' }]),
    ).toEqual({ text: 'boom', itemId: 't1' });
    expect(failureOf([])).toBeNull();
  });

  test('nestedText, fieldText, and statusTextOf extract strings from nested payloads', () => {
    expect(nestedText('hello')).toBe('hello');
    expect(nestedText({ message: { text: 'bad' } })).toBe('bad');
    expect(nestedText([{ text: 'from-array' }])).toBe('from-array');
    expect(nestedText(null)).toBeNull();

    expect(fieldText({ detail: { message: 'nested' } }, ['reason', 'detail'])).toBe('nested');
    expect(fieldText({ other: 1 }, ['reason'])).toBeNull();

    expect(statusTextOf({ outcome: 'failed' })).toBe('failed');
    expect(statusTextOf({ result: { kind: 'completed' } })).toBe('completed');
    expect(statusTextOf({})).toBe('ok');
  });
});
