import { describe, expect, test } from 'vitest';
import {
  fillZoom,
  nextPinchZoom,
  stepZoom,
  zoomAnchorRatio,
  zoomAnchorScroll,
} from '../src/board/artifact/viewers/zoom.js';

describe('zoom math', () => {
  test('fillZoom widens an image narrower than the stage to its padded width, capped at 400%', () => {
    expect(fillZoom(556, 16, 240)).toBeCloseTo(2.25, 5);
    expect(fillZoom(556, 16, 20)).toBe(4);
    expect(fillZoom(556, 16, 540)).toBeNull();
    expect(fillZoom(556, 16, 1200)).toBeNull();
    expect(fillZoom(0, 16, 240)).toBeNull();
  });

  test('stepZoom steps up and down including sub-25% fit scales', () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(0.18, -1)).toBe(0.1);
    expect(stepZoom(0.18, 1)).toBe(0.25);
    expect(stepZoom(4, 1)).toBe(4);
  });

  test('nextPinchZoom scales smoothly on ctrl+wheel and clamps within bounds', () => {
    expect(nextPinchZoom(1, -50, 0)).toBeGreaterThan(1.5);
    expect(nextPinchZoom(1, 50, 0)).toBeLessThan(0.7);
    expect(nextPinchZoom(4, -100, 0)).toBe(4);
    expect(nextPinchZoom(0.1, 100, 0)).toBe(0.1);
    expect(nextPinchZoom(1, -3, 1)).toBeGreaterThan(1.4);
  });

  test('zoomAnchorScroll keeps the cursor point stationary across scale changes', () => {
    const anchor = zoomAnchorRatio({
      clientX: 350,
      clientY: 150,
      stageRect: { left: 0, top: 0 },
      contentRect: { left: 50, top: 50, width: 400, height: 400 },
    });
    expect(anchor).toEqual({ relX: 0.75, relY: 0.25, pointerX: 350, pointerY: 150 });
    expect(
      zoomAnchorScroll({
        anchor,
        stageRect: { left: 0, top: 0 },
        contentRect: { left: 8, top: 8, width: 1000, height: 1000 },
        scrollLeft: 0,
        scrollTop: 0,
      }),
    ).toEqual({ left: 408, top: 108 });
  });
});
