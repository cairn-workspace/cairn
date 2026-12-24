import { describe, expect, it } from 'vitest';
import { formatModelDisplayName, normalizeModelDisplayName } from '../src/records/model-display.js';

describe('formatModelDisplayName for Devin SWE variants', () => {
  it.each([
    ['swe-2-high', 'SWE-2'],
    ['swe-2-flash-medium', 'SWE-2 Flash'],
    ['swe-2-1-xhigh', 'SWE-2.1'],
    ['swe-2.1', 'SWE-2.1'],
    ['swe-2.1-high', 'SWE-2.1'],
    ['swe-2-none', 'SWE-2'],
    ['devin/swe-2-minimal', 'SWE-2'],
  ])('reads %s as the family without its effort: %s', (id, label) => {
    expect(formatModelDisplayName(id)).toBe(label);
  });
});

describe('formatModelDisplayName for Hunyuan variants and free suffixes', () => {
  it.each([
    ['hy4flash-free', 'Hy4 flash Free'],
    ['codebuddy/hy4flash-free', 'Hy4 flash Free'],
    ['opencode/hy4-flash-free', 'Hy4 flash Free'],
    ['opencode/opencode/hy4-flash-free', 'Hy4 flash Free'],
    ['hy4flash', 'Hy4 flash'],
    ['codebuddy/hy4flash', 'Hy4 flash'],
    ['hy4-flash', 'Hy4 flash'],
    ['hy4std', 'Hy4'],
    ['hy4-free', 'Hy4 Free'],
    ['opencode-go/hungerg-free', 'hungerg-free'],
  ])('formats %s as %s', (id, label) => {
    expect(formatModelDisplayName(id)).toBe(label);
  });
});

describe('normalizeModelDisplayName preserves Free identity for free-tier models', () => {
  it.each([
    ['hy4flash-free', 'Hy4 flash', 'Hy4 flash Free'],
    ['hy4flash', 'Hy4 flash', 'Hy4 flash'],
    ['hy4std', 'Hy4', 'Hy4'],
    ['hy4flash-free', 'Hy4 flash Free', 'Hy4 flash Free'],
    ['hy4flash-free', 'HY4 Flash Free', 'HY4 Flash Free'],
    ['hy4flash-free', 'Hy4 flash (free)', 'Hy4 flash (free)'],
    ['hy4flash-free', 'Hy4 flash 免费', 'Hy4 flash 免费'],
    ['hy4flash-free', undefined, 'hy4flash-free'],
    ['deepseek/deepseek-r1:free', 'DeepSeek R1', 'DeepSeek R1 Free'],
    ['iceman-contributor-free', 'Iceman Contributor', 'Iceman Contributor Free'],
    ['carefree', 'Carefree', 'Carefree'],
    ['hy4flash-free', 'Freedom', 'Freedom Free'],
  ])('normalizes (%s, %s) -> %s', (id, rawName, expected) => {
    expect(normalizeModelDisplayName(id, rawName)).toBe(expected);
  });
});
