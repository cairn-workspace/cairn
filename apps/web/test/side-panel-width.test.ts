import { describe, expect, it } from 'vitest';
import {
  clampPanelWidth,
  dockedThreadLayout,
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MIN,
  panelWidthMax,
  readPanelWidth,
} from '../src/components/side-panel-width.js';

describe('side panel width', () => {
  it('starts at the Tasks panel width when nothing is stored', () => {
    expect(readPanelWidth(null)).toBe(PANEL_WIDTH_DEFAULT);
    expect(PANEL_WIDTH_DEFAULT).toBe(360);
  });

  it('ignores stored values that are not numbers', () => {
    expect(readPanelWidth('wide')).toBe(PANEL_WIDTH_DEFAULT);
    expect(readPanelWidth('')).toBe(PANEL_WIDTH_DEFAULT);
    expect(readPanelWidth('NaN')).toBe(PANEL_WIDTH_DEFAULT);
  });

  it('keeps the stored width as saved, to be clamped only for display', () => {
    expect(readPanelWidth('560')).toBe(560);
    expect(readPanelWidth('800')).toBe(800);
    expect(clampPanelWidth(readPanelWidth('800'), 1200)).toBe(720);
    expect(clampPanelWidth(readPanelWidth('100'), 1440)).toBe(PANEL_WIDTH_MIN);
    expect(clampPanelWidth(readPanelWidth('5000'), 1440)).toBe(panelWidthMax(1440));
  });

  it('never lets the panel take more than 60% of the window', () => {
    expect(panelWidthMax(1440)).toBe(864);
    expect(clampPanelWidth(2000, 1200)).toBe(720);
  });

  it('never goes below the minimum, even in a narrow window', () => {
    expect(clampPanelWidth(10, 1440)).toBe(PANEL_WIDTH_MIN);
    expect(clampPanelWidth(500, 400)).toBe(PANEL_WIDTH_MIN);
  });

  it('rounds to whole pixels', () => {
    expect(clampPanelWidth(480.6, 1440)).toBe(481);
  });

  it('docks an open task between the conversation and the Tasks panel while the conversation keeps 400px', () => {
    expect(dockedThreadLayout(1440, 420)).toMatchObject({ width: 561, floating: false });
    expect(dockedThreadLayout(1920, 420)).toMatchObject({ width: 600, floating: false });
    expect(dockedThreadLayout(1320, 420)).toMatchObject({ width: 495, floating: false });
    expect(dockedThreadLayout(1260, 420)).toMatchObject({ width: 462, floating: true });
    expect(dockedThreadLayout(1220, 420)).toMatchObject({ width: 440, floating: true });
  });

  it('keeps a dragged task width until the conversation would drop under 400px, or the scrim under 80px', () => {
    expect(dockedThreadLayout(1680, 420, 700)).toEqual({ width: 700, max: 860, floating: false });
    expect(dockedThreadLayout(1680, 420, 2000)).toEqual({ width: 860, max: 860, floating: false });
    expect(dockedThreadLayout(1680, 420, 100)).toEqual({ width: 440, max: 860, floating: false });
    expect(dockedThreadLayout(1220, 420, 700)).toEqual({ width: 700, max: 720, floating: true });
    expect(dockedThreadLayout(1220, 420, 2000)).toEqual({ width: 720, max: 720, floating: true });
  });
});
