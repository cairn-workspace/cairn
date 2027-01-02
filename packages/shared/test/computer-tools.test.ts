import { describe, expect, it } from 'vitest';
import {
  COMPUTER_DESKTOP_TOOLS,
  COMPUTER_REMOTE_TOOLS,
  computerRemoteTools,
} from '../src/protocol/computer-tools.js';
import { TOOL_NAMES } from '../src/protocol/tool-names.js';

describe('protocol/computer-tools', () => {
  it('toggles takeover guidance in browser_act and preserves security invariants', () => {
    const withTakeover = computerRemoteTools({ takeover: true });
    const withoutTakeover = computerRemoteTools({ takeover: false });

    expect(withTakeover.map((t) => t.name)).toEqual([
      TOOL_NAMES.browserNavigate,
      TOOL_NAMES.browserSnapshot,
      TOOL_NAMES.browserAct,
      TOOL_NAMES.requestTakeover,
    ]);
    expect(COMPUTER_REMOTE_TOOLS).toEqual(withTakeover);

    const actWith = withTakeover.find((t) => t.name === TOOL_NAMES.browserAct);
    const actWithout = withoutTakeover.find((t) => t.name === TOOL_NAMES.browserAct);
    expect(actWith?.description).toContain('call request_takeover');
    expect(actWithout?.description).not.toContain('call request_takeover');
    expect(actWithout?.description).toContain('tell the owner which site needs them and stop.');
    expect(actWith?.description).toContain('submit_secret');
    expect(actWith?.description).toContain('【电脑与页面内容原文】');
  });

  it('marks only read-only observation tools as replaySafe across browser and desktop toolsets', () => {
    const replaySafeBrowser = COMPUTER_REMOTE_TOOLS.filter((t) => t.replaySafe).map((t) => t.name);
    expect(replaySafeBrowser).toEqual([TOOL_NAMES.browserSnapshot]);

    expect(COMPUTER_DESKTOP_TOOLS.map((t) => t.name)).toEqual([
      TOOL_NAMES.computerObserve,
      TOOL_NAMES.computerAct,
      TOOL_NAMES.desktopSnapshot,
      TOOL_NAMES.desktopAct,
    ]);
    const replaySafeDesktop = COMPUTER_DESKTOP_TOOLS.filter((t) => t.replaySafe).map((t) => t.name);
    expect(replaySafeDesktop).toEqual([TOOL_NAMES.computerObserve, TOOL_NAMES.desktopSnapshot]);
  });
});
