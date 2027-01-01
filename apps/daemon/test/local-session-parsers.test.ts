import { describe, expect, it } from 'vitest';
import {
  buildParsedSession,
  parseClaudeSession,
  parseCodexSession,
  parseGeminiSession,
  parseLocalSessionFile,
} from '../src/inventory/sessions/local-session-parsers.js';

describe('buildParsedSession', () => {
  it('returns null for empty turns and falls back to filename stem and mtime', () => {
    expect(
      buildParsedSession('claude', '/tmp/s1.jsonl', 1_700_000_000_000.4, {
        sessionId: '',
        cwd: '/repo',
        updatedAt: 0,
        firstUserText: '',
        turns: ['   '],
      }),
    ).toBeNull();

    const parsed = buildParsedSession('claude', '/tmp/session-abc.jsonl.zst', 1_700_000_000_000.6, {
      sessionId: '',
      cwd: '/repo',
      updatedAt: 0,
      firstUserText: '',
      turns: ['Only assistant turn'],
    });
    expect(parsed).toEqual({
      source: 'claude',
      sessionId: 'session-abc',
      title: 'Only assistant turn',
      projectCwd: '/repo',
      updatedAt: 1_700_000_000_001,
      summaryExcerpt: 'Only assistant turn',
      searchableText: 'Only assistant turn',
    });
  });

  it('clips long titles and excerpts cleanly across Unicode codepoints', () => {
    const longTitle = '🚀'.repeat(130);
    const longTurn = 'x'.repeat(300);
    const parsed = buildParsedSession('codex', '/tmp/a.jsonl', 1_000, {
      sessionId: 'id-1',
      cwd: '/work',
      updatedAt: 2_000,
      firstUserText: longTitle,
      turns: [longTitle, longTurn],
    });
    expect(parsed).not.toBeNull();
    expect([...(parsed?.title ?? '')]).toHaveLength(120);
    expect(parsed?.title.endsWith('…')).toBe(true);
    expect([...(parsed?.summaryExcerpt ?? '')]).toHaveLength(240);
    expect(parsed?.summaryExcerpt.endsWith('…')).toBe(true);
  });
});

describe('parseClaudeSession', () => {
  it('parses JSONL turns, skips malformed lines and noise blocks, and selects max timestamp', () => {
    const raw = [
      'not-json',
      JSON.stringify({
        session_id: 'claude-42',
        cwd: '/proj/app',
        timestamp: 1_700_000_000,
        type: 'user',
        message: {
          content: [
            { type: 'thinking', text: 'hidden thought' },
            { type: 'tool_use', text: 'ignored tool' },
            { type: 'text', text: 'Fix login bug' },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-06-01T12:00:00.000Z',
        type: 'assistant',
        message: {
          content: [{ type: 'output_text', output_text: 'Patched token validation' }],
        },
      }),
      JSON.stringify({
        type: 'system',
        message: { content: 'ignored system row' },
      }),
    ].join('\n');

    expect(parseClaudeSession(raw, '/home/u/.claude/x.jsonl', 999)).toEqual({
      source: 'claude',
      sessionId: 'claude-42',
      title: 'Fix login bug',
      projectCwd: '/proj/app',
      updatedAt: Date.parse('2026-06-01T12:00:00.000Z'),
      summaryExcerpt: 'Patched token validation',
      searchableText: 'Fix login bug Patched token validation',
    });
  });
});

describe('parseCodexSession', () => {
  it('parses session_meta, event_msg, and response_item messages while ignoring tool calls', () => {
    const raw = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: 1_710_000_000_000,
        payload: { id: 'codex-7', cwd: '/repo/cairn' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Add unit tests' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', role: 'assistant', content: 'ignored' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: 1_710_000_005_000,
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Tests added and passing' }],
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', text: 'All green' },
      }),
    ].join('\n');

    expect(parseCodexSession(raw, '/home/u/.codex/rollout.jsonl', 500)).toEqual({
      source: 'codex',
      sessionId: 'codex-7',
      title: 'Add unit tests',
      projectCwd: '/repo/cairn',
      updatedAt: 1_710_000_005_000,
      summaryExcerpt: 'All green',
      searchableText: 'Add unit tests Tests added and passing All green',
    });
  });
});

describe('parseGeminiSession and parseLocalSessionFile', () => {
  it('parses jsonl, json array, and json document shapes and rejects invalid json', () => {
    expect(parseGeminiSession('{bad', '/tmp/g.json', 100)).toBeNull();
    expect(parseGeminiSession('"primitive"', '/tmp/g.json', 100)).toBeNull();

    const jsonl = [
      JSON.stringify({ id: 'gem-1', projectCwd: '/g', role: 'user', text: 'Hello Gemini' }),
      JSON.stringify({ role: 'model', parts: [{ text: 'Hi there' }] }),
    ].join('\n');
    expect(parseGeminiSession(jsonl, '/tmp/g.jsonl', 1234)).toMatchObject({
      source: 'gemini',
      sessionId: 'gem-1',
      projectCwd: '/g',
      title: 'Hello Gemini',
      summaryExcerpt: 'Hi there',
      updatedAt: 1234,
    });

    const arrRaw = JSON.stringify([
      { role: 'user', message: 'Array prompt' },
      { type: 'gemini', content: 'Array reply' },
    ]);
    expect(parseGeminiSession(arrRaw, '/tmp/arr.json', 555)).toMatchObject({
      sessionId: 'arr',
      title: 'Array prompt',
      summaryExcerpt: 'Array reply',
    });

    const docRaw = JSON.stringify({
      sessionId: 'gem-doc',
      cwd: '/workspace',
      lastUpdated: 1_720_000_000,
      messages: [
        { role: 'user', content: 'Doc question' },
        { role: 'assistant', content: 'Doc answer' },
      ],
    });
    expect(parseLocalSessionFile('gemini', docRaw, '/tmp/doc.json', 1)).toEqual({
      source: 'gemini',
      sessionId: 'gem-doc',
      title: 'Doc question',
      projectCwd: '/workspace',
      updatedAt: 1_720_000_000_000,
      summaryExcerpt: 'Doc answer',
      searchableText: 'Doc question Doc answer',
    });

    expect(
      parseLocalSessionFile(
        'claude',
        JSON.stringify({ type: 'user', message: { content: 'hi' } }),
        '/tmp/c.jsonl',
        42,
      )?.source,
    ).toBe('claude');
    expect(
      parseLocalSessionFile(
        'codex',
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', text: 'hi' } }),
        '/tmp/x.jsonl',
        42,
      )?.source,
    ).toBe('codex');
  });
});
