import { describe, expect, it } from 'vitest';
import {
  argumentsErrorText,
  INVALID_ARGUMENT_STREAK_CAP,
  repairToolCallArguments,
} from '../src/tool-args-repair.js';

describe('tool-args-repair', () => {
  it('extracts received arguments from validation errors', () => {
    expect(INVALID_ARGUMENT_STREAK_CAP).toBe(3);
    expect(argumentsErrorText('no marker')).toBeUndefined();
    expect(argumentsErrorText('bad\n\nReceived arguments:\n{"a":1}')).toBe('{"a":1}');
  });

  it('repairs bare values while preserving boolean, null, and numeric literals', () => {
    const raw =
      '{"ok": false, "flag": true, "empty": null, "num": +1.5e2, "text": 有序列表（1. / 2.）}';
    expect(repairToolCallArguments(raw)).toEqual({
      ok: false,
      flag: true,
      empty: null,
      num: 150,
      text: '有序列表（1. / 2.）',
    });
  });

  it('rejects non-objects and oversized payloads', () => {
    expect(repairToolCallArguments('[1, 2, 3]')).toBeUndefined();
    expect(repairToolCallArguments('not json at all')).toBeUndefined();
    expect(repairToolCallArguments('x'.repeat(256 * 1024 + 1))).toBeUndefined();
  });
});
