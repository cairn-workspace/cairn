import { describe, expect, test } from 'vitest';
import {
  DEFAULT_DARK_PREVIEW_TOKENS,
  DEFAULT_LIGHT_PREVIEW_TOKENS,
  designSrcdoc,
  PREVIEW_THEME_SYNC_TYPE,
  withPreviewCsp,
} from '../../apps/web/src/board/artifact/srcdoc-html.js';
import { HTML_GATE_CONTROLS } from './verify-html.js';

describe('Cairn 5-item HTML gate deterministic contracts & control fixtures', () => {
  test('defines 1 positive control and 5 distinct negative failure controls covering all 5 gates', () => {
    const positives = HTML_GATE_CONTROLS.filter((c) => c.expectPass);
    const negatives = HTML_GATE_CONTROLS.filter((c) => !c.expectPass);
    expect(positives).toHaveLength(1);
    expect(negatives).toHaveLength(5);
    expect(new Set(negatives.map((c) => c.expectedFailedGate))).toEqual(
      new Set([
        'non_blank',
        'no_horizontal_overflow',
        'zero_runtime_errors',
        'theme_contrast_readability',
        'interactive_state_change',
      ]),
    );
  });

  test('injects dark and light Cairn theme tokens and postMessage listener into positive control fixture', () => {
    const positive = HTML_GATE_CONTROLS.find((c) => c.expectPass);
    if (positive === undefined) throw new Error('missing positive fixture');

    const darkHtml = designSrcdoc(withPreviewCsp(positive.html), {
      theme: 'dark',
      tokens: DEFAULT_DARK_PREVIEW_TOKENS,
    });
    expect(darkHtml).toContain('--cairn-canvas:#121212');
    expect(darkHtml).toContain('data-cairn-theme');
    expect(darkHtml).toContain(PREVIEW_THEME_SYNC_TYPE);

    const lightHtml = designSrcdoc(withPreviewCsp(positive.html), {
      theme: 'light',
      tokens: DEFAULT_LIGHT_PREVIEW_TOKENS,
    });
    expect(lightHtml).toContain('--cairn-canvas:#f4f4f1');
    expect(lightHtml).toContain('color-scheme:light');
  });
});
