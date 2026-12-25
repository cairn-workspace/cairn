import { describe, expect, test } from 'vitest';
import {
  buildBigramMatchQuery,
  extractCompoundIdentifiers,
  extractQueryEntityTokens,
  extractSearchQueryTokens,
  stemEnglishWord,
  tokenizeSearchIndexTerms,
} from '../src/search/cjk-fts5.js';

describe('extractSearchQueryTokens', () => {
  test('filters English and CJK stopwords while prioritizing numbers and long identifiers', () => {
    const tokens = extractSearchQueryTokens('What is the staging port 9443 for billing-proxy?');
    expect(tokens).not.toContain('what');
    expect(tokens).not.toContain('is');
    expect(tokens).not.toContain('the');
    expect(tokens).not.toContain('for');
    expect(tokens[0]).toBe('9443');
    expect(tokens).toContain('staging');
    expect(tokens).toContain('billing');
    expect(tokens).toContain('proxy');

    const cjk = extractSearchQueryTokens('请问我们的备份桶是什么');
    expect(cjk).not.toContain('请问');
    expect(cjk).not.toContain('我们');
    expect(cjk).not.toContain('什么');
    expect(cjk).toContain('备份');
    expect(cjk).toContain('份桶');
  });

  test('falls back to raw tokens when a query consists solely of stopwords', () => {
    expect(extractSearchQueryTokens('OR AND NOT')).toEqual(['or', 'and', 'not']);
    expect(buildBigramMatchQuery('OR AND NOT')).toBe('"or" OR "and" OR "not"');
  });
});

describe('stemming, compound identifiers, and entity tokens', () => {
  test('stems common English inflections deterministically', () => {
    expect(stemEnglishWord('allergic')).toBe('allerg');
    expect(stemEnglishWord('allergy')).toBe('allerg');
    expect(stemEnglishWord('visited')).toBe('visit');
    expect(stemEnglishWord('builds')).toBe('build');
    expect(stemEnglishWord('migrations')).toBe('migration');
    expect(stemEnglishWord('ordering')).toBe('order');
    expect(stemEnglishWord('running')).toBe('run');
    expect(stemEnglishWord('studies')).toBe('study');
  });

  test('extracts normalized compound identifiers and expands index/query terms', () => {
    expect(extractCompoundIdentifiers('Shipped v0.1.18 on mac-build-01.internal')).toEqual([
      'v0_1_18',
      'mac_build_01_internal',
    ]);
    const indexTerms = tokenizeSearchIndexTerms('Owner is allergic to hazelnuts; v0.1.18 shipped.');
    expect(indexTerms).toContain('allerg');
    expect(indexTerms).toContain('v0_1_18');
    const query = buildBigramMatchQuery('What nut allergy shipped in v0.1.18?');
    expect(query).toContain('"allerg"');
    expect(query).toContain('"v0_1_18"');
  });

  test('detects proper nouns, mixed-case terms, digits, and Latin terms in CJK queries', () => {
    const enEntities = extractQueryEntityTokens('Which city was visited, Osaka or Singapore?');
    expect(enEntities.has('osaka')).toBe(true);
    expect(enEntities.has('singapore')).toBe(true);
    expect(enEntities.has('which')).toBe(false);

    const mixedEntities = extractQueryEntityTokens('Harbor 项目的夜间归档在哪个桶？');
    expect(mixedEntities.has('harbor')).toBe(true);

    const camelEntities = extractQueryEntityTokens('TestFlight build 229 notes');
    expect(camelEntities.has('testflight')).toBe(true);
    expect(camelEntities.has('229')).toBe(true);
  });
});
