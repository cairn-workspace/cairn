import { describe, expect, it } from 'vitest';
import {
  formatModelDisplayName,
  isFreeModel,
  isFreeModelMetadata,
  normalizeModelDisplayName,
  stripFreeModelLabel,
} from '../src/models/model-display.js';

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
    ['hy4.4-flash-free', 'Hy4.4 flash Free'],
    ['hy4.4-flash:free', 'Hy4.4 flash Free'],
    ['hy4.4flash-free', 'Hy4.4 flash Free'],
    ['codebuddy/hy4.4-flash-free', 'Hy4.4 flash Free'],
    ['hy4.4-flash', 'Hy4.4 flash'],
    ['hy4flash', 'Hy4 flash'],
    ['codebuddy/hy4flash', 'Hy4 flash'],
    ['hy4-flash', 'Hy4 flash'],
    ['hy4std', 'Hy4'],
    ['hy4-free', 'Hy4 Free'],
    ['hunyuan-4-flash-free', 'Hunyuan 4 Flash Free'],
    ['hunyuan-4.4-flash-free', 'Hunyuan 4.4 Flash Free'],
    ['hunyuan-4.4-flash:free', 'Hunyuan 4.4 Flash Free'],
    ['hunyuan-4-flash', 'Hunyuan 4 Flash'],
    ['opencode-go/hungerg-free', 'hungerg-free'],
  ])('formats %s as %s', (id, label) => {
    expect(formatModelDisplayName(id)).toBe(label);
  });

  it('appends Free when explicit free or pricing metadata is provided', () => {
    expect(formatModelDisplayName('codebuddy/hy4.4-flash', { free: true })).toBe(
      'Hy4.4 flash Free',
    );
    expect(formatModelDisplayName('hy4flash', { pricing: { free: true } })).toBe('Hy4 flash Free');
    expect(formatModelDisplayName('hunyuan-4-flash', { pricing: { tier: 'free' } })).toBe(
      'Hunyuan 4 Flash Free',
    );
    expect(formatModelDisplayName('hy4.4-flash', { pricing: { input: 0, output: 0 } })).toBe(
      'Hy4.4 flash Free',
    );
    expect(formatModelDisplayName('hy4.4-flash-free', { free: true })).toBe('Hy4.4 flash Free');
    expect(formatModelDisplayName('hy4.4-flash', { free: false })).toBe('Hy4.4 flash');
  });
});

describe('normalizeModelDisplayName preserves Free identity for free-tier models', () => {
  it.each([
    ['hy4flash-free', 'Hy4 flash', 'Hy4 flash Free'],
    ['hy4.4-flash-free', 'HY4.4 Flash', 'HY4.4 Flash Free'],
    ['hy4.4-flash:free', 'HY4.4 Flash', 'HY4.4 Flash Free'],
    ['hunyuan-4-flash-free', 'Hunyuan 4 Flash', 'Hunyuan 4 Flash Free'],
    ['hy4flash', 'Hy4 flash', 'Hy4 flash'],
    ['hy4std', 'Hy4', 'Hy4'],
    ['hy4flash-free', 'Hy4 flash Free', 'Hy4 flash Free'],
    ['hy4flash-free', 'HY4 Flash Free', 'HY4 Flash Free'],
    ['hy4flash-free', 'Hy4 flash (free)', 'Hy4 flash (free)'],
    ['hy4flash-free', 'Hy4 flash 免费', 'Hy4 flash 免费'],
    ['hy4flash-free', undefined, 'Hy4 flash Free'],
    ['hy4flash-free', 'hy4flash-free', 'Hy4 flash Free'],
    ['hy4.1-flash-paid', 'Hy4.1 flash', 'Hy4.1 flash Paid'],
    ['deepseek/deepseek-r1:free', 'DeepSeek R1', 'DeepSeek R1 Free'],
    ['iceman-contributor-free', 'Iceman Contributor', 'Iceman Contributor Free'],
    ['carefree', 'Carefree', 'Carefree'],
    ['hy4flash-free', 'Freedom', 'Freedom Free'],
  ])('normalizes (%s, %s) -> %s', (id, rawName, expected) => {
    expect(normalizeModelDisplayName(id, rawName)).toBe(expected);
  });

  it('appends Free when explicit free or pricing metadata flags the model', () => {
    expect(normalizeModelDisplayName('hy4.4-flash', 'HY4.4 Flash', { free: true })).toBe(
      'HY4.4 Flash Free',
    );
    expect(normalizeModelDisplayName('codebuddy/hy4flash', 'Hy4 flash', { isFree: true })).toBe(
      'Hy4 flash Free',
    );
    expect(
      normalizeModelDisplayName('hunyuan-4-flash', 'Hunyuan 4 Flash', { pricing: { free: true } }),
    ).toBe('Hunyuan 4 Flash Free');
    expect(
      normalizeModelDisplayName('hy4.4-flash', 'HY4.4 Flash', { pricing: { tier: 'free' } }),
    ).toBe('HY4.4 Flash Free');
    expect(
      normalizeModelDisplayName('hy4.4-flash', 'HY4.4 Flash', {
        pricing: { input: 0, output: 0 },
      }),
    ).toBe('HY4.4 Flash Free');
    expect(normalizeModelDisplayName('hy4.4-flash', 'HY4.4 Flash Free', { free: true })).toBe(
      'HY4.4 Flash Free',
    );
    expect(normalizeModelDisplayName('hy4.4-flash-free', 'HY4.4 Flash', { free: false })).toBe(
      'HY4.4 Flash',
    );
  });
});

describe('isFreeModelMetadata, isFreeModel, and stripFreeModelLabel', () => {
  it('detects free-tier metadata accurately', () => {
    expect(isFreeModelMetadata({ free: true })).toBe(true);
    expect(isFreeModelMetadata({ isFree: true })).toBe(true);
    expect(isFreeModelMetadata({ pricing: { free: true } })).toBe(true);
    expect(isFreeModelMetadata({ pricing: { tier: 'Free' } })).toBe(true);
    expect(isFreeModelMetadata({ tier: 'free' })).toBe(true);
    expect(isFreeModelMetadata({ pricing: { input: 0, output: 0 } })).toBe(true);
    expect(isFreeModelMetadata({ pricing: { input: 0, output: 0.5 } })).toBe(false);
    expect(isFreeModelMetadata({ free: false, pricing: { free: true } })).toBe(false);
    expect(isFreeModelMetadata(undefined)).toBe(false);
  });

  it('detects free models from id suffix, label, or metadata', () => {
    expect(isFreeModel('codebuddy/hy4.4-flash-free', 'HY4.4 Flash')).toBe(true);
    expect(isFreeModel('codebuddy/hy4.4-flash:free', 'HY4.4 Flash')).toBe(true);
    expect(isFreeModel('codebuddy/hy4.4-flash', 'HY4.4 Flash', { free: true })).toBe(true);
    expect(isFreeModel('codebuddy/hy4.4-flash', 'HY4.4 Flash Free')).toBe(true);
    expect(isFreeModel('codebuddy/hy4.4-flash', 'HY4.4 Flash')).toBe(false);
    expect(isFreeModel('codebuddy/hy4.4-flash-free', 'HY4.4 Flash', { free: false })).toBe(false);
  });

  it('strips trailing free markers for badge rendering without emptying labels', () => {
    expect(stripFreeModelLabel('Hy4.4 flash Free')).toBe('Hy4.4 flash');
    expect(stripFreeModelLabel('HY4.4 Flash (free)')).toBe('HY4.4 Flash');
    expect(stripFreeModelLabel('Hy4 flash 免费')).toBe('Hy4 flash');
    expect(stripFreeModelLabel('hy4.4-flash-free')).toBe('hy4.4-flash');
    expect(stripFreeModelLabel('Carefree')).toBe('Carefree');
    expect(stripFreeModelLabel('Free')).toBe('Free');
  });
});

describe('CodeBuddy x0.00 credits free model metadata (#7721)', () => {
  it('detects x0.00 credits and numeric 0 as free while keeping paid credits non-free', () => {
    const freeFixture = {
      description: 'x0.00 credits',
      _meta: {
        supportsImages: true,
        supportsReasoning: true,
        credits: 'x0.00 credits',
        maxInputTokens: 960000,
      },
    };
    const paidFixture = {
      description: 'x0.03 credits',
      _meta: {
        supportsImages: true,
        supportsReasoning: true,
        credits: 'x0.03 credits',
        maxInputTokens: 960000,
      },
    };
    expect(isFreeModelMetadata(freeFixture)).toBe(true);
    expect(isFreeModelMetadata({ description: '0 credits' })).toBe(true);
    expect(isFreeModelMetadata({ description: 'Hy4.1 flash (x0.00 credits)' })).toBe(true);
    expect(isFreeModelMetadata({ description: 'x 0.00 credits' })).toBe(true);
    expect(isFreeModelMetadata({ description: '\t'.repeat(50_000) })).toBe(false);
    expect(isFreeModelMetadata({ _meta: { credits: 0 } })).toBe(true);
    expect(isFreeModelMetadata(paidFixture)).toBe(false);
    expect(isFreeModelMetadata({ _meta: { credits: 0.03 } })).toBe(false);
    expect(normalizeModelDisplayName('hy4.1-flash', 'Hy4.1 flash', freeFixture)).toBe(
      'Hy4.1 flash Free',
    );
    expect(normalizeModelDisplayName('hy4.1-flash-paid', 'Hy4.1 flash', paidFixture)).toBe(
      'Hy4.1 flash Paid',
    );
    expect(formatModelDisplayName('hy4.1-flash-paid')).toBe('Hy4.1 flash Paid');
  });
});
