import { describe, expect, test } from 'vitest';
import { messageText } from '../src/services/conversations/conversation-page.js';

describe('conversation-page formatting', () => {
  test('messageText formats strings, arrays, text blocks, modelCall, toolcall, and structured blocks', () => {
    expect(messageText('hello')).toBe('hello');
    expect(messageText(['a', { type: 'text', text: 'b' }])).toBe('a\nb');
    expect(messageText(null)).toBe('');
    expect(messageText(123)).toBe('');
    expect(messageText({ type: 'text', text: 'plain' })).toBe('plain');
    expect(messageText({ type: 'text', text: 99 })).toBe('[structured payload omitted]');
    expect(messageText({ kind: 'modelCall' })).toBe('');
    expect(messageText({ kind: 'toolcall', call: { name: 'bash', isError: false } })).toBe(
      '[toolcall: bash; payload omitted]',
    );
    expect(messageText({ kind: 'toolcall', call: { isError: true } })).toBe(
      '[toolcall: unknown (error); payload omitted]',
    );
    expect(messageText({ kind: 'toolcall', call: null })).toBe('[structured payload omitted]');
    expect(messageText({ type: 'tool_use', name: 'read_file' })).toBe('[tool_use: read_file]');
    expect(messageText({ type: 'tool_result' })).toBe('[tool_result: payload omitted]');
    expect(messageText({ unrelated: true })).toBe('[structured payload omitted]');
  });
});
