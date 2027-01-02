import { describe, expect, it } from 'vitest';
import {
  formatOwnBrowserSetup,
  OWN_BROWSER_TOOL,
  OWN_BROWSER_TOOL_DEF,
  type OwnBrowserSetup,
  ownBrowserSetupOf,
} from '../src/protocol/own-browser.js';

describe('protocol/own-browser', () => {
  it('round-trips setup states via formatOwnBrowserSetup and ownBrowserSetupOf', () => {
    const cases: OwnBrowserSetup[] = [
      { state: 'not-connected' },
      { state: 'paused' },
      { state: 'pairing', code: '482 910' },
      { state: 'pairing', code: null },
    ];
    for (const setup of cases) {
      expect(ownBrowserSetupOf(formatOwnBrowserSetup(setup))).toEqual(setup);
    }
    expect(ownBrowserSetupOf('plain text without marker')).toBeNull();
    expect(ownBrowserSetupOf('[own-browser-setup: unknown]')).toBeNull();
    expect(OWN_BROWSER_TOOL_DEF.name).toBe(OWN_BROWSER_TOOL);
  });
});
