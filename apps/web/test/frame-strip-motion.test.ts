import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { frameStripAnimationName, frameStripKeyframes } from '../src/lib/frame-strip.js';

const APP_CSS = readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');

describe('the stroke strip animation costs nothing on the main thread', () => {
  test('the strip never steps: WebKit runs a stepped transform animation on the main thread every frame', () => {
    const rule = /\.frame-strip-row \{[^}]*\}/.exec(APP_CSS)?.[0] ?? '';
    expect(rule).toContain('animation-timing-function: linear');
    expect(rule).not.toContain('steps(');
  });

  test('each column is held as its own keyframe span so linear timing shows the same frames steps() did', () => {
    const css = frameStripKeyframes(4);
    expect(css).toMatch(new RegExp(`^@keyframes ${frameStripAnimationName(4)}\\{`));
    const spans = [...css.matchAll(/([\d.]+)%,([\d.]+)%\{transform:translateX\((-?[\d.]+)%\)\}/g)];
    expect(spans.map((m) => m[3])).toEqual(['0', '-25', '-50', '-75', '-100']);
    expect(Number(spans[0]![1])).toBe(0);
    expect(Number(spans[1]![1])).toBeCloseTo(100 / 3 / 4, 3);
  });
});
