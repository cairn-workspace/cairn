import { describe, expect, it } from 'vitest';
import { expandCrossLingualQuery } from '../src/memory/memory-xling.js';

describe('memory-xling', () => {
  it('expands English terms and stems to Chinese bigrams and records equivalents', () => {
    const res = expandCrossLingualQuery('deployments rollback');
    expect(res.ftsTerms).toContain('发布');
    expect(res.ftsTerms).toContain('部署');
    expect(res.ftsTerms).toContain('回滚');
    expect(res.equivalentsByToken.get('rollback')?.has('回滚')).toBe(true);
    expect(res.equivalentsByToken.get('deployments')?.has('部署')).toBe(true);
  });

  it('expands Chinese phrases to English words and long stems', () => {
    const res = expandCrossLingualQuery('端口 通知');
    expect(res.ftsTerms).toContain('port');
    expect(res.ftsTerms).toContain('ports');
    expect(res.ftsTerms).toContain('notify');
    expect(res.ftsTerms).toContain('alert');
    expect(res.equivalentsByToken.get('端口')?.has('port')).toBe(true);
    expect(res.equivalentsByToken.get('通知')?.has('alert')).toBe(true);
  });

  it('normalizes NFKC/case and returns empty expansion for unmatched terms', () => {
    const nfkc = expandCrossLingualQuery('ＰＯＲＴ');
    expect(nfkc.ftsTerms).toContain('端口');

    const none = expandCrossLingualQuery('xylophone quasar');
    expect(none.ftsTerms).toEqual([]);
    expect(none.equivalentsByToken.size).toBe(0);
  });
});
