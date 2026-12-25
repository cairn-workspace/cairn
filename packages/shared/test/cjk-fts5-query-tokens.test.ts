import { describe, expect, test } from 'vitest';
import {
  buildBigramMatchQuery,
  extractSearchQueryTokens,
  tokenizeCjkBigrams,
} from '../src/search/cjk-fts5.js';

describe('extractSearchQueryTokens and buildBigramMatchQuery', () => {
  test('strips English and CJK stopwords while keeping high-signal tokens', () => {
    const enTokens = extractSearchQueryTokens(
      'What nut allergy should I keep in mind when ordering drinks?',
    );
    expect(enTokens).toContain('allergy');
    expect(enTokens).toContain('nut');
    expect(enTokens).toContain('drinks');
    expect(enTokens).not.toContain('what');
    expect(enTokens).not.toContain('should');
    expect(enTokens).not.toContain('when');

    const zhTokens = extractSearchQueryTokens('当前网关健康检查监听哪个端口？');
    expect(zhTokens).toContain('网关');
    expect(zhTokens).toContain('健康');
    expect(zhTokens).toContain('端口');
    expect(zhTokens).not.toContain('当前');
    expect(zhTokens).not.toContain('哪个');
  });

  test('prioritizes digits and identifier tokens ahead of shorter tokens', () => {
    const tokens = extractSearchQueryTokens('fix api v2 port 8080 timeout');
    const idx8080 = tokens.indexOf('8080');
    const idxApi = tokens.indexOf('api');
    expect(idx8080).toBeGreaterThanOrEqual(0);
    expect(idxApi).toBeGreaterThanOrEqual(0);
    expect(idx8080).toBeLessThan(idxApi);
  });

  test('falls back to unfiltered tokens when all query tokens are stopwords', () => {
    const tokens = extractSearchQueryTokens('what is this');
    expect(tokens.length).toBeGreaterThan(0);
    expect(buildBigramMatchQuery('what is this')).not.toBe('');
  });

  test('keeps tokenizeCjkBigrams backward-compatible for indexing', () => {
    const tokens = tokenizeCjkBigrams('What is 网关 port 8080');
    expect(tokens).toEqual(expect.arrayContaining(['what', 'is', '网关', 'port', '8080']));
  });
});
