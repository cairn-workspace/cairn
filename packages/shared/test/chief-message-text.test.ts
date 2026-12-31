import { describe, expect, it } from 'vitest';
import {
  cleanChiefUserText,
  extractPlainMessageText,
  isChiefPromptEcho,
  isImTurnPrompt,
  isSearchableNotice,
  isSilentWakePrompt,
  visibleChiefMessageText,
} from '../src/protocol/chief-message-text.js';
import { CHIEF_NOTICE_KIND } from '../src/protocol/message.js';

describe('chief-message-text helpers', () => {
  it('distinguishes IM turn prompts from silent wake prompts', () => {
    expect(isImTurnPrompt('  [wake:im] provenance=im:telegram hello')).toBe(true);
    expect(isImTurnPrompt('[wake:timer] check build')).toBe(false);

    expect(isSilentWakePrompt('[wake:timer] check build')).toBe(true);
    expect(isSilentWakePrompt('[wake:im] provenance=im:telegram hello')).toBe(false);
    expect(isSilentWakePrompt('regular user message')).toBe(false);
  });

  it('identifies chief prompt echoes while never flagging explicit user origin', () => {
    expect(isChiefPromptEcho({ id: 'user-step-1', origin: 'user' })).toBe(false);
    expect(isChiefPromptEcho({ id: 'msg-1', origin: 'task-prompt' })).toBe(true);
    expect(isChiefPromptEcho({ id: 'msg-2', origin: 'synthetic' })).toBe(true);
    expect(isChiefPromptEcho({ id: 'user-step-1' })).toBe(true);
    expect(isChiefPromptEcho({ id: 'msg-3', origin: null })).toBe(false);
  });

  it('cleans wake prefixes and extracts plain text from strings, arrays, and objects', () => {
    expect(cleanChiefUserText('[wake:timer]   ship release  ')).toBe('ship release');

    expect(extractPlainMessageText('plain')).toBe('plain');
    expect(
      extractPlainMessageText([
        'a',
        { type: 'text', text: 'b' },
        { type: 'image', text: 'ignored' },
        { type: 'text', text: 123 },
        null,
        42,
      ]),
    ).toBe('ab');
    expect(extractPlainMessageText({ type: 'text', text: 'single' })).toBe('single');
    expect(extractPlainMessageText({ type: 'tool_use', text: 'no' })).toBe('');
    expect(extractPlainMessageText(null)).toBe('');
    expect(extractPlainMessageText(99)).toBe('');
  });

  it('filters searchable notices against retry-parking provenance and runtimeUpdate notices', () => {
    expect(
      isSearchableNotice({
        kind: CHIEF_NOTICE_KIND,
        message: 'Done',
        provenance: 'task:123',
      }),
    ).toBe(true);

    expect(
      isSearchableNotice({
        kind: CHIEF_NOTICE_KIND,
        message: 'Parked',
        provenance: 'retry-parking:step-1',
      }),
    ).toBe(false);

    expect(
      isSearchableNotice({
        kind: CHIEF_NOTICE_KIND,
        message: 'Update required',
        provenance: 'task:123',
        runtimeUpdate: { task: 't1', runtime: 'Claude Code', current: '1.0', required: '2.0' },
      }),
    ).toBe(false);
  });
});

describe('visibleChiefMessageText', () => {
  it('filters user echoes, orchestrated todo prompts, and empty cleaned text', () => {
    expect(
      visibleChiefMessageText({ id: 'user-1', role: 'user', origin: 'task-prompt', content: 'hi' }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({ id: 'm1', role: 'user', origin: 'user', content: '   ' }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 'm2',
        role: 'user',
        origin: 'user',
        content: '编排请求：[Build](todo:t-1)',
      }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 'm3',
        role: 'user',
        origin: 'user',
        content: '[wake:timer]   ',
      }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 'm4',
        role: 'user',
        origin: 'user',
        content: [{ type: 'text', text: '[wake:timer] Check PR' }],
      }),
    ).toEqual({ role: 'user', text: 'Check PR' });
  });

  it('filters empty assistant rows and raw API error prefixes', () => {
    expect(visibleChiefMessageText({ id: 'a1', role: 'assistant', content: '  ' })).toBeNull();
    expect(
      visibleChiefMessageText({ id: 'a2', role: 'assistant', content: 'API Error: 500 boom' }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 'a3',
        role: 'assistant',
        content: [{ type: 'text', text: '  All checks green. ' }],
      }),
    ).toEqual({ role: 'assistant', text: 'All checks green.' });
  });

  it('parses system notices from JSON strings or objects and ignores invalid/unsearchable/other roles', () => {
    const validNotice = {
      kind: CHIEF_NOTICE_KIND,
      message: '  Build succeeded  ',
      provenance: 'task:42',
    };
    expect(
      visibleChiefMessageText({ id: 's1', role: 'system', content: JSON.stringify(validNotice) }),
    ).toEqual({ role: 'assistant', text: 'Build succeeded' });
    expect(visibleChiefMessageText({ id: 's2', role: 'system', content: validNotice })).toEqual({
      role: 'assistant',
      text: 'Build succeeded',
    });
    expect(visibleChiefMessageText({ id: 's3', role: 'system', content: '{bad json' })).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 's4',
        role: 'system',
        content: { ...validNotice, provenance: 'retry-parking:x' },
      }),
    ).toBeNull();
    expect(
      visibleChiefMessageText({
        id: 's5',
        role: 'system',
        content: { ...validNotice, message: '   ' },
      }),
    ).toBeNull();
    expect(visibleChiefMessageText({ id: 't1', role: 'tool', content: 'ignored' })).toBeNull();
  });
});
