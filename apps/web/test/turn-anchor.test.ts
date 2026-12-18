import { describe, expect, it } from 'vitest';
import {
  computeClampedSpacerHeight,
  computeSafeTopInset,
  computeTurnAnchorLayout,
  easeOutExpo,
  shortTurnStillHasRoom,
} from '../src/chief/turn-anchor.js';
import { realGapOf, spacerHeightOf } from '../src/components/chat/jump-to-latest.js';

describe('turn-anchor geometry helpers', () => {
  it('computes safe top inset across desktop, mobile narrow-chrome, and compact viewports', () => {
    expect(
      computeSafeTopInset({
        streamPaddingTop: 32,
        fadeTop: 24,
        fadeInsetTop: 0,
        viewportHeight: 788,
      }),
    ).toBe(32);

    expect(
      computeSafeTopInset({
        streamPaddingTop: 32,
        fadeTop: 120,
        fadeInsetTop: 72,
        viewportHeight: 712,
      }),
    ).toBe(120);

    expect(
      computeSafeTopInset({
        streamPaddingTop: 32,
        fadeTop: 120,
        fadeInsetTop: 72,
        viewportHeight: 280,
      }),
    ).toBe(98);
  });

  it('keeps short threads with room unscrolled and zero-spacer', () => {
    expect(
      computeTurnAnchorLayout({
        viewportHeight: 788,
        naturalContentHeight: 420,
        realContentHeight: 420,
        anchorTopInScroll: 310,
        anchorHeight: 36,
        topInset: 32,
      }),
    ).toEqual({
      overflows: false,
      targetScrollTop: 0,
      spacerHeight: 0,
      needsScroll: false,
    });
  });

  it('engages top anchor on short threads when the sent bubble crowds the bottom composer room', () => {
    const layout = computeTurnAnchorLayout({
      viewportHeight: 788,
      naturalContentHeight: 760,
      realContentHeight: 760,
      anchorTopInScroll: 690,
      anchorHeight: 36,
      topInset: 32,
    });
    expect(layout.overflows).toBe(true);
    expect(layout.needsScroll).toBe(true);
    expect(layout.targetScrollTop).toBe(658);
    expect(layout.spacerHeight).toBe(686);
  });

  it('anchors overflowing turns near topInset and reserves exact bottom spacer room', () => {
    const layout = computeTurnAnchorLayout({
      viewportHeight: 788,
      naturalContentHeight: 4042,
      realContentHeight: 4042,
      anchorTopInScroll: 3922,
      anchorHeight: 36,
      topInset: 32,
    });
    expect(layout).toEqual({
      overflows: true,
      targetScrollTop: 3890,
      spacerHeight: 636,
      needsScroll: true,
    });
  });

  it('clamps tall user bubbles so enough bottom room remains for typing/reply start', () => {
    const layout = computeTurnAnchorLayout({
      viewportHeight: 788,
      naturalContentHeight: 3000,
      realContentHeight: 3000,
      anchorTopInScroll: 2100,
      anchorHeight: 700,
      topInset: 32,
    });
    expect(layout.overflows).toBe(true);
    expect(layout.targetScrollTop).toBe(2152);
    expect(layout.spacerHeight).toBe(0);
  });

  it('drops spacer cleanly once a long reply fills past the viewport', () => {
    const layout = computeTurnAnchorLayout({
      viewportHeight: 788,
      naturalContentHeight: 5240,
      realContentHeight: 5240,
      anchorTopInScroll: 3922,
      anchorHeight: 36,
      topInset: 32,
    });
    expect(layout).toEqual({
      overflows: true,
      targetScrollTop: 3890,
      spacerHeight: 0,
      needsScroll: true,
    });
  });

  it('keeps short turns motionless until reply growth actually crowds the viewport floor', () => {
    expect(
      shortTurnStillHasRoom({
        viewportHeight: 788,
        anchorTopInScroll: 320,
        anchorHeight: 36,
        topInset: 32,
      }),
    ).toBe(true);
    expect(
      shortTurnStillHasRoom({
        viewportHeight: 788,
        anchorTopInScroll: 640,
        anchorHeight: 36,
        topInset: 32,
      }),
    ).toBe(false);
  });

  it('shrinks the spacer clamp-safely without jumping backward on user scroll up', () => {
    expect(
      computeClampedSpacerHeight({
        currentSpacerHeight: 636,
        scrollTop: 3690,
        viewportHeight: 788,
        realContentHeight: 4042,
      }),
    ).toBe(436);

    expect(
      computeClampedSpacerHeight({
        currentSpacerHeight: 436,
        scrollTop: 3100,
        viewportHeight: 788,
        realContentHeight: 4042,
      }),
    ).toBe(0);
  });

  it('produces a monotonic easeOutExpo curve bounded in [0, 1]', () => {
    expect(easeOutExpo(-0.2)).toBe(0);
    expect(easeOutExpo(0)).toBe(0);
    expect(easeOutExpo(1)).toBe(1);
    expect(easeOutExpo(1.5)).toBe(1);
    const early = easeOutExpo(0.1);
    const mid = easeOutExpo(0.4);
    const late = easeOutExpo(0.8);
    expect(early).toBeGreaterThan(0.4);
    expect(mid).toBeGreaterThan(early);
    expect(late).toBeGreaterThan(mid);
    expect(late).toBeLessThan(1);
  });

  it('computes realGapOf excluding transient turn-anchor-spacer height', () => {
    const vp = {
      scrollHeight: 4678,
      scrollTop: 3890,
      clientHeight: 788,
      querySelector: (selector: string) =>
        selector === '[data-slot="turn-anchor-spacer"]' ? { offsetHeight: 636 } : null,
    };

    expect(spacerHeightOf(vp)).toBe(636);
    expect(realGapOf(vp)).toBe(-636);

    const vpAfterLongReply = {
      scrollHeight: 5240,
      scrollTop: 3890,
      clientHeight: 788,
      querySelector: () => ({ offsetHeight: 0 }),
    };
    expect(spacerHeightOf(vpAfterLongReply)).toBe(0);
    expect(realGapOf(vpAfterLongReply)).toBe(562);
  });
});

describe('reserve never exceeds the viewport', () => {
  it('a stale, too-small content height cannot ask for more reserve than one screen', () => {
    const layout = computeTurnAnchorLayout({
      viewportHeight: 708,
      naturalContentHeight: 2000,
      realContentHeight: 200,
      anchorTopInScroll: 1500,
      anchorHeight: 60,
      topInset: 24,
    });
    expect(layout.spacerHeight).toBeLessThanOrEqual(708);
  });
});
