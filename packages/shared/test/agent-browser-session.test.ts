import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  agentBrowserScopeOfScreen,
  agentBrowserSessionName,
  agentBrowserSessionOfScreen,
  workerBrowserScopeKey,
} from '../src/node/agent-browser-session.js';

describe('agent-browser-session', () => {
  test('derives deterministic 10-hex sha256 session name prefixed with cairn-', () => {
    const expected = `cairn-${createHash('sha256').update('chief:team-1').digest('hex').slice(0, 10)}`;
    expect(agentBrowserSessionName('chief:team-1')).toBe(expected);
    expect(agentBrowserSessionName('chief:team-1')).toMatch(/^cairn-[0-9a-f]{10}$/);
    expect(agentBrowserSessionName('chief:team-1')).not.toBe(
      agentBrowserSessionName('chief:team-2'),
    );
  });

  test('maps browser:<name> screen keys to chief:<name> and leaves other scopes unchanged', () => {
    expect(agentBrowserScopeOfScreen('browser:alpha')).toBe('chief:alpha');
    expect(agentBrowserScopeOfScreen('browser:worker-42')).toBe('chief:worker-42');
    expect(agentBrowserScopeOfScreen('chief:alpha')).toBe('chief:alpha');
    expect(agentBrowserScopeOfScreen('plain')).toBe('plain');
  });

  test('composes screen scope key into agent-browser session name and worker key', () => {
    const key = workerBrowserScopeKey('sess-99');
    expect(key).toBe('browser:worker-sess-99');
    expect(agentBrowserSessionOfScreen(key)).toBe(agentBrowserSessionName('chief:worker-sess-99'));
    expect(agentBrowserSessionOfScreen('custom-scope')).toBe(
      agentBrowserSessionName('custom-scope'),
    );
  });
});
