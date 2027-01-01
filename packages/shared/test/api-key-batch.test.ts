import { describe, expect, test } from 'vitest';
import {
  batchImportApiKeysRequestSchema,
  maskBatchApiKey,
  parseApiKeyBatchText,
  resolveBatchVendorMeta,
} from '../src/models/api-key-batch.js';

const tok = (...parts: string[]) => parts.join('-');

describe('parseApiKeyBatchText', () => {
  test('parses .env KEY=value, export prefix, quotes, inline comments, and raw keys', () => {
    const antKey = tok('sk', 'ant', 'fixture000001');
    const openaiKey = tok('sk', 'proj', 'fixture000002');
    const orKey = tok('sk', 'or', 'v1', 'fixture000003');
    const dsKey = tok('sk', 'deepseekfixture0004');
    const xaiKey = tok('xai', 'fixture000005');
    const groqKey = ['gsk', 'fixture000006'].join('_');

    const raw = [
      '# Production keys',
      '',
      `ANTHROPIC_API_KEY="${antKey}"`,
      `export OPENAI_API_KEY='${openaiKey}'`,
      `${orKey}`,
      `DEEPSEEK_API_KEY=${dsKey} # primary`,
      `${xaiKey}`,
      `${groqKey}`,
    ].join('\n');

    const parsed = parseApiKeyBatchText(raw);
    expect(parsed).toHaveLength(6);
    expect(parsed[0]).toMatchObject({
      line: 3,
      envKey: 'ANTHROPIC_API_KEY',
      vendor: 'anthropic',
      apiKey: antKey,
      invalidReason: null,
    });
    expect(parsed[1]).toMatchObject({
      line: 4,
      envKey: 'OPENAI_API_KEY',
      vendor: 'openai',
      apiKey: openaiKey,
      invalidReason: null,
    });
    expect(parsed[2]).toMatchObject({
      line: 5,
      envKey: null,
      vendor: 'openrouter',
      apiKey: orKey,
      invalidReason: null,
    });
    expect(parsed[3]).toMatchObject({
      line: 6,
      envKey: 'DEEPSEEK_API_KEY',
      vendor: 'deepseek',
      apiKey: dsKey,
      invalidReason: null,
    });
    expect(parsed[4]).toMatchObject({
      line: 7,
      envKey: null,
      vendor: 'xai',
      apiKey: xaiKey,
      invalidReason: null,
    });
    expect(parsed[5]).toMatchObject({
      line: 8,
      envKey: null,
      vendor: 'groq',
      apiKey: groqKey,
      invalidReason: null,
    });
  });

  test('flags empty, placeholder, malformed, and unknown-vendor entries', () => {
    const raw = [
      'OPENAI_API_KEY=',
      'ANTHROPIC_API_KEY=your-api-key-here',
      'OPENAI_API_KEY=short',
      'RANDOM_UNKNOWN_KEY=abcdefghijklmnop',
      'unrecognizedtokenvalue123456',
    ].join('\n');

    const parsed = parseApiKeyBatchText(raw);
    expect(parsed.map((p) => p.invalidReason)).toEqual([
      'empty-key',
      'placeholder-key',
      'malformed-key',
      'unknown-vendor',
      'unknown-vendor',
    ]);
  });

  test('masks keys without exposing middle characters and validates request schema', () => {
    const key = tok('sk', 'ant', 'fixture9999abcd');
    expect(maskBatchApiKey(key)).toBe('sk-ant-...abcd');
    expect(maskBatchApiKey('short')).toBe('****');
    expect(
      batchImportApiKeysRequestSchema.safeParse({ rawText: `OPENAI_API_KEY=${key}` }).success,
    ).toBe(true);
    expect(batchImportApiKeysRequestSchema.safeParse({ rawText: '' }).success).toBe(false);
  });
  test('distinguishes real keys containing "key" from placeholders, unquotes empty quotes, and flags whitespace', () => {
    const keyWithWord = tok('sk', 'ant', 'mykey123456');
    const raw = [
      'OPENAI_API_KEY=""',
      'OPENAI_API_KEY=your_demo_key_here',
      `ANTHROPIC_API_KEY="${keyWithWord}"`,
      'OPENAI_API_KEY=abcdefgh ijklmnop',
      'OPENAI_API_KEY="mismatched_quote_value',
    ].join('\n');

    const parsed = parseApiKeyBatchText(raw);
    expect(parsed.map((p) => [p.apiKey, p.invalidReason])).toEqual([
      ['', 'empty-key'],
      ['your_demo_key_here', 'placeholder-key'],
      [keyWithWord, null],
      ['abcdefgh ijklmnop', 'malformed-key'],
      ['"mismatched_quote_value', null],
    ]);
  });

  test('detects Google AI Studio keys via AIza prefix and GEMINI_API_KEY / GOOGLE_API_KEY env names', () => {
    const key1 = ['AIza', 'SyAlphaProjectKey000001'].join('');
    const key2 = ['AIza', 'SyBetaProjectKey0000002'].join('');
    const key3 = ['AIza', 'SyGammaProjectKey000003'].join('');
    const raw = [key1, `GEMINI_API_KEY=${key2}`, `export GOOGLE_API_KEY="${key3}"`].join('\n');

    const parsed = parseApiKeyBatchText(raw);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      line: 1,
      envKey: null,
      vendor: 'google',
      label: 'Google',
      apiKey: key1,
      invalidReason: null,
    });
    expect(parsed[1]).toMatchObject({
      line: 2,
      envKey: 'GEMINI_API_KEY',
      vendor: 'google',
      label: 'Google',
      apiKey: key2,
      invalidReason: null,
    });
    expect(parsed[2]).toMatchObject({
      line: 3,
      envKey: 'GOOGLE_API_KEY',
      vendor: 'google',
      label: 'Google',
      apiKey: key3,
      invalidReason: null,
    });
  });

  test('resolves Google batch endpoint metadata with authHeader disabled and free Gemini models seeded', () => {
    const meta = resolveBatchVendorMeta('google');
    expect(meta?.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(meta?.api).toBe('openai-completions');
    expect(meta?.authHeader).toBe(false);
    expect(meta?.models?.every((m) => m.free === true)).toBe(true);
    expect(meta?.models?.map((m) => m.id)).toContain('gemini-3.5-flash-lite');
    expect(resolveBatchVendorMeta('unknown-vendor')).toBeNull();
  });
});
