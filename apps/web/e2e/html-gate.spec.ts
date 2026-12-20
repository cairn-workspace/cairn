import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { HTML_GATE_CONTROLS, verifyHtmlDeliverable } from '../../../eval/html-gate/verify-html.js';

test('Cairn 5-item automated HTML Chromium gate rejects 5 broken controls and passes native-token interactive HTML across dark+light and 1440/800', async ({
  browser,
}) => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  for (const fixture of HTML_GATE_CONTROLS) {
    const result = await verifyHtmlDeliverable(fixture.html, { repoRoot }, browser);
    if (fixture.expectPass) {
      expect(result.passed, `${fixture.id}: ${result.violations.join('; ')}`).toBe(true);
      expect(result.violations).toEqual([]);
    } else {
      expect(result.passed, `${fixture.id} must fail`).toBe(false);
      const expected = result.checks.find((c) => c.gate === fixture.expectedFailedGate);
      expect(expected?.passed, `${fixture.id} must fail ${fixture.expectedFailedGate}`).toBe(false);
    }
  }
});
