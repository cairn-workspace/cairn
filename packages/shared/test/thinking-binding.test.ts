import { describe, expect, it } from 'vitest';
import { createThinkingBindingGuard } from '../src/models/thinking-binding.js';

type Block = Record<string, unknown>;
type Msg = { role: string; content: unknown };
type Payload = { system?: unknown; tools?: unknown; messages: Msg[] };

const think = (signature: string, thinking = 't'): Block => ({
  type: 'thinking',
  thinking,
  signature,
});
const redacted = (data: string): Block => ({ type: 'redacted_thinking', data });
const text = (t: string, extra: Block = {}): Block => ({ type: 'text', text: t, ...extra });

describe('createThinkingBindingGuard', () => {
  it('returns non-Anthropic payloads unchanged by reference', () => {
    const guard = createThinkingBindingGuard();
    expect(guard.apply('k', null)).toBeNull();
    expect(guard.apply('k', 'raw')).toBe('raw');
    expect(guard.apply('k', 42)).toBe(42);
    const arr = [1, 2];
    expect(guard.apply('k', arr)).toBe(arr);
    const noMsgs = { system: 's' };
    expect(guard.apply('k', noMsgs)).toBe(noMsgs);
    const badMsgs = { messages: 'nope' };
    expect(guard.apply('k', badMsgs)).toBe(badMsgs);
  });

  it('ignores cache_control-only edits and string vs text-block equivalence', () => {
    const guard = createThinkingBindingGuard();
    const first: Payload = {
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 't1', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [think('sig-1'), text('ok')] },
      ],
    };
    expect(guard.apply('k', first)).toBe(first);

    const second: Payload = {
      system: [{ type: 'text', text: 'sys' }],
      tools: [{ name: 't1' }],
      messages: [
        { role: 'user', content: [text('hello', { cache_control: { type: 'ephemeral' } })] },
        { role: 'assistant', content: [think('sig-1'), text('ok'), think('sig-appended')] },
      ],
    };
    expect(guard.apply('k', second)).toBe(second);
  });

  it('strips all bound thinking blocks when system or tools change', () => {
    for (const field of ['system', 'tools'] as const) {
      const guard = createThinkingBindingGuard();
      const base: Payload = {
        system: 'sys-1',
        tools: [{ name: 'a' }],
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [think('sig-a'), redacted('red-a'), think(''), redacted(''), text('ans')],
          },
        ],
      };
      expect(guard.apply('k', base)).toBe(base);

      const changed: Payload = {
        ...base,
        [field]: field === 'system' ? 'sys-2' : [{ name: 'b' }],
      };
      const out = guard.apply('k', changed);
      expect(out).not.toBe(changed);
      expect(out.messages[1]?.content).toEqual([think(''), redacted(''), text('ans')]);

      const replay = guard.apply('k', { ...changed, messages: base.messages });
      expect(replay.messages[1]?.content).toEqual([think(''), redacted(''), text('ans')]);
    }
  });

  it('cuts at role mismatch, block mismatch, or non-final message length change', () => {
    const guard = createThinkingBindingGuard();
    const base: Payload = {
      messages: [
        { role: 'assistant', content: [think('sig-0'), text('zero')] },
        { role: 'user', content: [text('u1')] },
        { role: 'assistant', content: [think('sig-2'), redacted('red-2'), text('two')] },
      ],
    };
    expect(guard.apply('k', base)).toBe(base);

    const blockMut: Payload = {
      messages: [
        { role: 'assistant', content: [think('sig-0'), text('zero')] },
        { role: 'user', content: [text('u1-edited')] },
        { role: 'assistant', content: [think('sig-2'), redacted('red-2'), text('two')] },
      ],
    };
    const out1 = guard.apply('k', blockMut);
    expect(out1.messages[0]?.content).toEqual([think('sig-0'), text('zero')]);
    expect(out1.messages[2]?.content).toEqual([text('two')]);

    const guardRole = createThinkingBindingGuard();
    guardRole.apply('r', base);
    const roleMut: Payload = {
      messages: [
        { role: 'assistant', content: [think('sig-0'), text('zero')] },
        { role: 'assistant', content: [text('u1')] },
        { role: 'assistant', content: [think('sig-2'), text('two')] },
      ],
    };
    const outRole = guardRole.apply('r', roleMut);
    expect(outRole.messages[0]?.content).toEqual([think('sig-0'), text('zero')]);
    expect(outRole.messages[1]?.content).toEqual([text('u1')]);
    expect(outRole.messages[2]?.content).toEqual([text('two')]);

    const guardLen = createThinkingBindingGuard();
    guardLen.apply('l', base);
    const lenMut: Payload = {
      messages: [
        { role: 'assistant', content: [think('sig-0'), text('zero'), text('extra')] },
        { role: 'user', content: [text('u1')] },
        { role: 'assistant', content: [think('sig-2'), text('two')] },
      ],
    };
    const outLen = guardLen.apply('l', lenMut);
    expect(outLen.messages[0]?.content).toEqual([think('sig-0'), text('zero'), text('extra')]);
    expect(outLen.messages[2]?.content).toEqual([text('two')]);
  });

  it('drops assistant messages emptied by stripping while keeping non-assistant empty messages', () => {
    const guard = createThinkingBindingGuard();
    const base: Payload = {
      system: 's1',
      messages: [
        { role: 'user', content: null },
        { role: 'assistant', content: [think('only-sig')] },
        { role: 'user', content: [redacted('user-red')] },
      ],
    };
    guard.apply('k', base);
    const out = guard.apply('k', { ...base, system: 's2' });
    expect(out.messages).toEqual([
      { role: 'user', content: null },
      { role: 'user', content: [] },
    ]);
  });

  it('handles reject() with HEAD_CHANGE, FIRST_CHANGE, direct binding error, dedup, and key isolation', () => {
    const guard = createThinkingBindingGuard();
    expect(
      guard.reject(
        'missing',
        'messages.0.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation',
      ),
    ).toBe(false);

    const payload: Payload = {
      messages: [
        { role: 'assistant', content: [think('s0'), text('a')] },
        { role: 'assistant', content: [redacted('r1'), think('s1'), text('b')] },
        { role: 'assistant', content: [text('plain')] },
      ],
    };
    guard.apply('k1', payload);
    guard.apply('k2', payload);

    expect(guard.reject('k1', 'unrelated error')).toBe(false);
    expect(
      guard.reject(
        'k1',
        'messages.2.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation',
      ),
    ).toBe(false);

    expect(
      guard.reject(
        'k1',
        'messages.1.content.1: Invalid `signature` in `thinking` block. The block is bound to a different conversation',
      ),
    ).toBe(true);
    expect(
      guard.reject(
        'k1',
        'messages.1.content.1: Invalid `signature` in `thinking` block. The block is bound to a different conversation',
      ),
    ).toBe(false);

    const after1 = guard.apply('k1', payload);
    expect(after1.messages[0]?.content).toEqual([think('s0'), text('a')]);
    expect(after1.messages[1]?.content).toEqual([redacted('r1'), text('b')]);
    expect(guard.apply('k2', payload)).toBe(payload);

    expect(
      guard.reject(
        'k1',
        'messages.1.content.1: Invalid `data` in `redacted_thinking` block. The block is bound to a different conversation; first at `messages.1.content.0`',
      ),
    ).toBe(true);
    const after2 = guard.apply('k1', payload);
    expect(after2.messages[0]?.content).toEqual([think('s0'), text('a')]);
    expect(after2.messages[1]?.content).toEqual([text('b')]);

    expect(
      guard.reject(
        'k2',
        'The `system` changed. messages.1.content.0: Invalid `data` in `redacted_thinking` block. The block is bound to a different conversation',
      ),
    ).toBe(true);
    const afterK2 = guard.apply('k2', payload);
    expect(afterK2.messages[0]?.content).toEqual([text('a')]);
    expect(afterK2.messages[1]?.content).toEqual([text('b')]);
  });
});
