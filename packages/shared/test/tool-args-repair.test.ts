import { describe, expect, it } from 'vitest';
import {
  argumentsErrorText,
  INVALID_ARGUMENT_STREAK_CAP,
  repairScatteredToolArguments,
  repairToolCallArguments,
} from '../src/tools/tool-args-repair.js';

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

  it('repairs scattered array items and stray object items without mutating valid inputs', () => {
    const itemSchema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content', 123],
    };
    const rootSchema = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        files: { type: 'array', items: itemSchema },
        notes: {
          type: 'array',
          items: { type: 'object', properties: { text: { type: 'string' } } },
        },
        tags: { type: 'array', items: { type: 'string' } },
      },
    };

    const alreadyValid = {
      title: 'ok',
      files: [{ path: 'a.ts', content: '1' }],
      tags: ['x'],
    };
    expect(repairScatteredToolArguments(alreadyValid, rootSchema)).toBe(alreadyValid);

    const scattered = {
      title: 'ok',
      files: [{ path: 'a.ts' }, { content: '1' }],
    };
    expect(repairScatteredToolArguments(scattered, rootSchema)).toEqual({
      title: 'ok',
      files: [{ path: 'a.ts', content: '1' }],
    });

    const strayMoved = {
      title: 'ok',
      files: [{ path: 'a.ts', content: '1' }],
      path: 'b.ts',
      content: '2',
    };
    expect(repairScatteredToolArguments(strayMoved, rootSchema)).toEqual({
      title: 'ok',
      files: [
        { path: 'a.ts', content: '1' },
        { path: 'b.ts', content: '2' },
      ],
    });

    expect(
      repairScatteredToolArguments(strayMoved, { ...rootSchema, additionalProperties: false }),
    ).toBe(strayMoved);

    expect(
      repairScatteredToolArguments(
        { files: [{ path: 'a.ts', content: '1' }], text: 'note' },
        rootSchema,
      ),
    ).toEqual({ files: [{ path: 'a.ts', content: '1' }], text: 'note' });

    expect(
      repairScatteredToolArguments(
        { files: 'not-an-array', path: 'b.ts', content: '2' },
        rootSchema,
      ),
    ).toEqual({ files: 'not-an-array', path: 'b.ts', content: '2' });

    expect(
      repairScatteredToolArguments(
        { files: [{ path: 'a.ts', content: '1' }], path: 'b.ts', content: '2', extra: 1 },
        rootSchema,
      ),
    ).toEqual({ files: [{ path: 'a.ts', content: '1' }], path: 'b.ts', content: '2', extra: 1 });

    expect(
      repairScatteredToolArguments(
        { files: [{ path: 'a.ts', content: '1' }], path: 'b.ts' },
        rootSchema,
      ),
    ).toEqual({ files: [{ path: 'a.ts', content: '1' }], path: 'b.ts' });

    const twoMatchingLists = {
      type: 'object',
      properties: {
        a: { type: 'array', items: itemSchema },
        b: { type: 'array', items: itemSchema },
      },
    };
    const ambiguous = { a: [], b: [], path: 'p', content: 'c' };
    expect(repairScatteredToolArguments(ambiguous, twoMatchingLists)).toBe(ambiguous);
  });

  it('leaves non-repairable arrays, primitives, and mismatched schemas untouched', () => {
    const arraySchema = {
      type: 'array',
      items: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
      },
    };
    const validArr = [{ a: 1, b: 2 }];
    expect(repairScatteredToolArguments(validArr, arraySchema)).toBe(validArr);

    const overlapping = [{ a: 1 }, { a: 2, b: 3 }];
    expect(repairScatteredToolArguments(overlapping, arraySchema)).toBe(overlapping);

    const primitiveArr = ['x'];
    expect(repairScatteredToolArguments(primitiveArr, arraySchema)).toBe(primitiveArr);
    expect(
      repairScatteredToolArguments(primitiveArr, { type: 'array', items: { type: 'string' } }),
    ).toBe(primitiveArr);

    const noRequiredSchema = {
      type: 'array',
      items: { type: 'object', properties: { a: { type: 'number' } } },
    };
    expect(repairScatteredToolArguments(overlapping, noRequiredSchema)).toBe(overlapping);

    expect(repairScatteredToolArguments('hello', { type: 'object', properties: {} })).toBe('hello');
    expect(repairScatteredToolArguments(null, { type: 'object', properties: {} })).toBeNull();
    expect(repairScatteredToolArguments({ a: 1 }, { type: 'string' })).toEqual({ a: 1 });
    expect(repairScatteredToolArguments({ a: 1 }, null)).toEqual({ a: 1 });
  });
});
