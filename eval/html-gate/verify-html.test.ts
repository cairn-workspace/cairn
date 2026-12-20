import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { HTML_GATE_CONTROLS, verifyHtmlDeliverable, withHtmlGateBrowser } from './verify-html.js';

describe('Cairn 5-item automated HTML deliverable Chromium gate', { timeout: 60_000 }, () => {
  test('catches all 5 broken HTML failure modes and passes native-token interactive HTML across dark+light and 1440+800', async () => {
    const repoRoot = resolve('.');
    await withHtmlGateBrowser(repoRoot, async (browser) => {
      for (const fixture of HTML_GATE_CONTROLS) {
        const result = await verifyHtmlDeliverable(fixture.html, { repoRoot }, browser);
        if (fixture.expectPass) {
          expect(result.passed, `${fixture.id}: ${result.violations.join('; ')}`).toBe(true);
          expect(result.violations).toEqual([]);
        } else {
          expect(result.passed, `${fixture.id} must be rejected`).toBe(false);
          const expected = result.checks.find((c) => c.gate === fixture.expectedFailedGate);
          expect(expected?.passed, `${fixture.id} should fail ${fixture.expectedFailedGate}`).toBe(
            false,
          );
        }
      }
    });
  });
});
