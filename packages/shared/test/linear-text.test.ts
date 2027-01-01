import { describe, expect, it } from 'vitest';
import {
  type BracketLinkShape,
  findBracketLinks,
  lastLineStart,
  matchesInOrderWithinSegment,
  nextIndexFinder,
  replaceBracketLinks,
  replaceDelimitedSpans,
  replaceTags,
  trimEndChars,
  trimStartChars,
} from '../src/tools/linear-text.js';

const MD_LINK_SHAPE: BracketLinkShape = {
  opener: /\[/,
  labelEnd: /\]/,
  head: '](',
  targetEnd: /[)\s]/,
};

describe('linear-text', () => {
  it('trims leading/trailing characters and locates last line starts', () => {
    expect(trimStartChars('///hello///', '/')).toBe('hello///');
    expect(trimStartChars('///', '/')).toBe('');
    expect(trimStartChars('hello', '/')).toBe('hello');

    expect(trimEndChars('///hello///', '/')).toBe('///hello');
    expect(trimEndChars('///', '/')).toBe('');
    expect(trimEndChars('hello', '/')).toBe('hello');

    expect(lastLineStart('')).toBe(0);
    expect(lastLineStart('single line')).toBe(0);
    expect(lastLineStart('first\nsecond')).toBe(6);
    expect(lastLineStart('a\nb\nc')).toBe(4);
    expect(lastLineStart('trailing\n')).toBe(9);
  });

  it('replaces delimited spans with case sensitivity, ignoreCase escaping, and unclosed tag preservation', () => {
    const htmlRule = {
      open: /<([a-z]+)>/i,
      close: (match: RegExpExecArray) => `</${match[1]}>`,
      ignoreCase: true,
    };
    expect(
      replaceDelimitedSpans('pre <Code>body</CODE> mid <open>unclosed <open>still', htmlRule, (s) =>
        s.toUpperCase(),
      ),
    ).toBe('pre <CODE>BODY</CODE> mid <open>unclosed <open>still');

    const exactRule = {
      open: /\{\{/,
      close: () => '}}',
    };
    expect(
      replaceDelimitedSpans('a {{one}} b {{two}} c {{unclosed', exactRule, (span) =>
        span.slice(2, -2).trim(),
      ),
    ).toBe('a one b two c {{unclosed');

    expect(replaceTags('<b>hello</b> <unclosed', '')).toBe('hello <unclosed');
  });

  it('matches ordered parts within a single segment without crossing separators', () => {
    const matcher = matchesInOrderWithinSegment(/\n+/, [/alpha/i, /beta/, /gamma/]);
    expect(matcher.test('ALPHA ... beta ... gamma')).toBe(true);
    expect(matcher.test('line1\nalpha beta gamma\nline3')).toBe(true);
    expect(matcher.test('beta alpha gamma')).toBe(false);
    expect(matcher.test('alpha beta\ngamma')).toBe(false);
    expect(matcher.test('alpha gamma')).toBe(false);
  });

  it('finds and replaces bracket links monotonically while skipping malformed or rejected links', () => {
    const findColon = nextIndexFinder('a:b:c', /:/g);
    expect(findColon(0)).toBe(1);
    expect(findColon(1)).toBe(1);
    expect(findColon(2)).toBe(3);
    expect(findColon(4)).toBe(Number.POSITIVE_INFINITY);

    const text =
      'See [docs](https://example.com) and [bad](javascript:alert(1)) plus [unclosed](https://x and [ok](https://ok.dev).';
    const links = findBracketLinks(text, MD_LINK_SHAPE, (_label, target) =>
      target.startsWith('https://'),
    );
    expect(findBracketLinks('[plain] (https://not-a-link.dev)', MD_LINK_SHAPE)).toEqual([]);
    expect(links).toEqual([
      { start: 4, end: 31, label: 'docs', target: 'https://example.com' },
      { start: 93, end: 113, label: 'ok', target: 'https://ok.dev' },
    ]);

    expect(
      replaceBracketLinks(
        text,
        MD_LINK_SHAPE,
        (link) => `${link.label}<${link.target}>`,
        (_label, target) => target.startsWith('https://'),
      ),
    ).toBe(
      'See docs<https://example.com> and [bad](javascript:alert(1)) plus [unclosed](https://x and ok<https://ok.dev>.',
    );
  });
});
