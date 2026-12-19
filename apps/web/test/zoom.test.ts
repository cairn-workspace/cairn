import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  fillZoom,
  MAX_ZOOM,
  MIN_ZOOM,
  nextPinchZoom,
  stepZoom,
  type Zoom,
  ZoomControl,
  zoomAnchorRatio,
  zoomAnchorScroll,
} from '../src/board/artifact/viewers/zoom.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderZoomControl(zoom: Zoom, fitScale = 1): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TooltipProvider, {
        children: createElement(ZoomControl, { zoom, fitScale, onChange: () => {} }),
      }),
    }),
  );
}

function buttonTag(html: string, testId: string): string {
  const match = html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`));
  expect(match, `missing button ${testId}`).not.toBeNull();
  return match![0];
}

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

describe('ZoomControl bounds disabled state', () => {
  test('disables zoom-out at MIN_ZOOM and keeps zoom-in enabled', () => {
    const html = renderZoomControl(MIN_ZOOM);
    expect(buttonTag(html, 'artifact-zoom-out')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
    expect(buttonTag(html, 'artifact-zoom-in')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
  });

  test('disables zoom-in at MAX_ZOOM and keeps zoom-out enabled', () => {
    const html = renderZoomControl(MAX_ZOOM);
    expect(buttonTag(html, 'artifact-zoom-in')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
    expect(buttonTag(html, 'artifact-zoom-out')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
  });

  test('keeps both zoom buttons enabled within bounds', () => {
    const html = renderZoomControl(1);
    expect(buttonTag(html, 'artifact-zoom-out')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
    expect(buttonTag(html, 'artifact-zoom-in')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
  });

  test('disables zoom buttons when fitScale reaches or exceeds bounds or drifts within step epsilon', () => {
    const atSubMinFit = renderZoomControl('fit', 0.05);
    expect(buttonTag(atSubMinFit, 'artifact-zoom-out')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
    expect(buttonTag(atSubMinFit, 'artifact-zoom-in')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);

    const atMaxFit = renderZoomControl('fit', MAX_ZOOM);
    expect(buttonTag(atMaxFit, 'artifact-zoom-in')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
    expect(buttonTag(atMaxFit, 'artifact-zoom-out')).not.toMatch(/\bdisabled(?:=""|(?=[\s>]))/);

    const nearMin = renderZoomControl(MIN_ZOOM + 0.0005);
    expect(buttonTag(nearMin, 'artifact-zoom-out')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);

    const nearMax = renderZoomControl(MAX_ZOOM - 0.0005);
    expect(buttonTag(nearMax, 'artifact-zoom-in')).toMatch(/\bdisabled(?:=""|(?=[\s>]))/);
  });
});
