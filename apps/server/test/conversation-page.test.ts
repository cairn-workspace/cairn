import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, message } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  historyMessageText,
  historySearchText,
  messageText,
  readConversationPage,
  traceMetadataOf,
} from '../src/services/conversations/conversation-page.js';
import { bootServer } from './helpers.js';

describe('conversation-page formatting and pagination', () => {
  test('traceMetadataOf identifies modelCall metadata in strings and objects', () => {
    expect(traceMetadataOf({ kind: 'modelCall', tokens: 10 })).toBe('modelCall');
    expect(traceMetadataOf(JSON.stringify({ kind: 'modelCall' }))).toBe('modelCall');
    expect(traceMetadataOf('not-json')).toBeNull();
    expect(traceMetadataOf(null)).toBeNull();
    expect(traceMetadataOf(42)).toBeNull();
    expect(traceMetadataOf(['modelCall'])).toBeNull();
    expect(traceMetadataOf(JSON.stringify(['modelCall']))).toBeNull();
    expect(traceMetadataOf({ kind: 'other' })).toBeNull();
  });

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

  test('historyMessageText extracts JSON payloads, toolcall results, and tool blocks', () => {
    expect(historyMessageText('plain text')).toBe('plain text');
    expect(
      historyMessageText(
        JSON.stringify({ kind: 'toolcall', call: { name: 'bash', result: 'ok' } }),
      ),
    ).toBe('[toolcall: bash]\nok');
    expect(historyMessageText('{"noKind":1}')).toBe('{"noKind":1}');
    expect(historyMessageText('{invalid')).toBe('{invalid');
    expect(historyMessageText(JSON.stringify([{ type: 'text', text: 'from-array' }]))).toBe(
      'from-array',
    );
    expect(historyMessageText('[invalid')).toBe('[invalid');
    expect(historyMessageText(['x', { type: 'text', text: 'y' }])).toBe('x\ny');
    expect(historyMessageText(null)).toBe('');
    expect(historyMessageText(7)).toBe('');
    expect(historyMessageText({ type: 'text', text: 'direct' })).toBe('direct');
    expect(
      historyMessageText({ kind: 'toolcall', call: { name: 'bash', isError: true, result: '  ' } }),
    ).toBe('[toolcall: bash (error)]');
    expect(historyMessageText({ kind: 'toolcall', call: { isError: true, result: 'boom' } })).toBe(
      '[toolcall: unknown (error)]\nboom',
    );
    expect(historyMessageText({ kind: 'toolcall', call: { name: 'nil', result: null } })).toBe(
      '[toolcall: nil]',
    );
    expect(
      historyMessageText({ kind: 'toolcall', call: { name: 'undef', result: undefined } }),
    ).toBe('[toolcall: undef]');
    expect(
      historyMessageText({
        kind: 'toolcall',
        call: { name: 'arr', result: ['line1', { text: 'line2' }] },
      }),
    ).toBe('[toolcall: arr]\nline1\nline2');
    expect(
      historyMessageText({ kind: 'toolcall', call: { name: 'obj', result: { count: 3 } } }),
    ).toBe('[toolcall: obj]\n{"count":3}');
    expect(historyMessageText({ kind: 'toolcall', call: { name: 'num', result: 42 } })).toBe(
      '[toolcall: num]\n42',
    );
    expect(historyMessageText({ type: 'tool_use', name: 'grep' })).toBe('[tool_use: grep]');
    expect(historyMessageText({ type: 'tool_use' })).toBe('[tool_use: payload omitted]');
    expect(historyMessageText({ other: 1 })).toBe('');
  });

  test('historySearchText keeps exact 20000-char boundary and truncates beyond it', () => {
    const exact = 'a'.repeat(20_000);
    expect(historySearchText(exact)).toBe(exact);

    const over = `${'h'.repeat(18_000)}MIDDLE${'t'.repeat(2_000)}`;
    const result = historySearchText(over);
    expect(result).toBe(`${'h'.repeat(18_000)}\n[...]\n${'t'.repeat(2_000)}`);
  });

  test('readConversationPage paginates, skips trace metadata, and rejects missing cursor', () => {
    const s = bootServer();
    expect(readConversationPage(s.db, 'conv-empty')).toEqual({
      messages: [],
      truncated: false,
      nextBefore: null,
    });

    s.db
      .insert(message)
      .values([
        { id: 'm1', conversationId: 'conv-1', role: 'user', content: 'first', createdAt: 100 },
        {
          id: 'm2',
          conversationId: 'conv-1',
          role: 'assistant',
          content: 'second',
          createdAt: 100,
        },
        {
          id: 'm-trace',
          conversationId: 'conv-1',
          role: 'system',
          content: { kind: 'modelCall', tokens: 5 },
          createdAt: 150,
        },
        { id: 'm3', conversationId: 'conv-1', role: 'user', content: 'third', createdAt: 200 },
      ])
      .run();

    const full = readConversationPage(s.db, 'conv-1');
    expect(full.truncated).toBe(false);
    expect(full.nextBefore).toBeNull();
    expect(full.messages.map((m) => m.id)).toEqual(['m3', 'm2', 'm1']);

    const older = readConversationPage(s.db, 'conv-1', 'm2');
    expect(older.truncated).toBe(false);
    expect(older.nextBefore).toBeNull();
    expect(older.messages.map((m) => m.id)).toEqual(['m1']);

    expect(() => readConversationPage(s.db, 'conv-1', 'missing-id')).toThrow(HttpError);
  });

  test('readConversationPage truncates multi-message pages, oversized single messages, and reads chief threads', () => {
    const s = bootServer();
    const half = 'x'.repeat(35_000);
    s.db
      .insert(message)
      .values([
        { id: 'p1', conversationId: 'conv-big', role: 'user', content: half, createdAt: 100 },
        { id: 'p2', conversationId: 'conv-big', role: 'assistant', content: half, createdAt: 200 },
      ])
      .run();

    const page1 = readConversationPage(s.db, 'conv-big');
    expect(page1.truncated).toBe(true);
    expect(page1.nextBefore).toBe('p2');
    expect(page1.messages.map((m) => m.id)).toEqual(['p2']);

    const page2 = readConversationPage(s.db, 'conv-big', page1.nextBefore ?? undefined);
    expect(page2.truncated).toBe(false);
    expect(page2.nextBefore).toBeNull();
    expect(page2.messages.map((m) => m.id)).toEqual(['p1']);

    s.db
      .insert(message)
      .values({
        id: 'huge-1',
        conversationId: 'conv-huge',
        role: 'assistant',
        content: 'z'.repeat(70_000),
        createdAt: 300,
      })
      .run();

    const hugePage = readConversationPage(s.db, 'conv-huge');
    expect(hugePage.truncated).toBe(true);
    expect(hugePage.nextBefore).toBe('huge-1');
    expect(hugePage.messages).toHaveLength(1);
    expect(JSON.stringify(hugePage).length).toBe(60_000);

    const chiefThreadId = 'chief-thread-test';
    s.db
      .insert(chiefThread)
      .values({
        id: chiefThreadId,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'test',
        sessionId: 'sess-1',
        sessionOpenedAt: 400,
        createdAt: 400,
        updatedAt: 400,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'cm-1',
        threadId: chiefThreadId,
        role: 'assistant',
        content: 'chief reply',
        createdAt: 400,
      })
      .run();

    const chiefPage = readConversationPage(s.db, chiefThreadId);
    expect(chiefPage.truncated).toBe(false);
    expect(chiefPage.messages.map((m) => m.content)).toEqual(['chief reply']);
  });
});
