import { describe, expect, it } from 'vitest';
import type { ComputerRecord } from '../src/protocol/computer.js';
import {
  COMPUTER_HANDOFF_TIMEOUT_MS,
  TAKEOVER_HANDED_BACK,
} from '../src/protocol/computer-tool-constants.js';
import {
  takeoverCardOf,
  takeoverComputer,
  takeoverMinutesLeft,
} from '../src/protocol/takeover-card.js';

function makeComputer(overrides: Partial<ComputerRecord> = {}): ComputerRecord {
  return {
    id: 'comp-1',
    kind: 'browser',
    scopeKey: 'browser:m-1',
    state: 'running',
    machine: {
      id: 'm-1',
      name: 'MacBook',
      online: true,
    },
    controlHolder: 'none',
    handoffReason: null,
    activity: null,
    ...overrides,
  };
}

describe('takeover-card protocol helpers', () => {
  it('parses a waiting request_takeover toolcall message', () => {
    const content = {
      kind: 'toolcall',
      call: {
        name: 'request_takeover',
        arguments: { reason: 'Sign in to GitHub' },
        startedAt: 1_700_000_000_000,
      },
    };
    expect(takeoverCardOf(content, 'msg-1')).toEqual({
      id: 'msg-1',
      reason: 'Sign in to GitHub',
      startedAt: 1_700_000_000_000,
      endedAt: null,
      outcome: 'waiting',
    });
  });

  it('parses wrapped cairn__request_takeover and JSON-stringified content', () => {
    const content = JSON.stringify({
      kind: 'toolcall',
      call: {
        name: 'cairn__request_takeover',
        arguments: { reason: 'Complete 2FA' },
        startedAt: 1000,
        endedAt: 5000,
        result: [{ type: 'text', text: TAKEOVER_HANDED_BACK }],
      },
    });
    expect(takeoverCardOf(content, 'msg-2')).toEqual({
      id: 'msg-2',
      reason: 'Complete 2FA',
      startedAt: 1000,
      endedAt: 5000,
      outcome: 'handed-back',
    });
  });

  it('marks timed-out or failed request_takeover calls as not-done', () => {
    expect(
      takeoverCardOf(
        {
          kind: 'toolcall',
          call: {
            name: 'request_takeover',
            arguments: { reason: 'Log in' },
            startedAt: 1000,
            endedAt: 901_000,
            result: 'Timed out waiting for owner handoff.',
          },
        },
        'msg-3',
      )?.outcome,
    ).toBe('not-done');

    expect(
      takeoverCardOf(
        {
          kind: 'toolcall',
          call: {
            name: 'request_takeover',
            arguments: { reason: 'Log in' },
            startedAt: 1000,
            isError: true,
            result: TAKEOVER_HANDED_BACK,
          },
        },
        'msg-4',
      )?.outcome,
    ).toBe('not-done');
  });

  it('returns null for non-takeover toolcalls and plain text', () => {
    expect(takeoverCardOf('plain text', 'm1')).toBeNull();
    expect(
      takeoverCardOf(
        {
          kind: 'toolcall',
          call: { name: 'browser_snapshot', arguments: {} },
        },
        'm2',
      ),
    ).toBeNull();
  });

  it('computes remaining minutes clamped at zero', () => {
    const start = 1_700_000_000_000;
    expect(takeoverMinutesLeft(null, start)).toBeNull();
    expect(takeoverMinutesLeft(start, start)).toBe(15);
    expect(takeoverMinutesLeft(start, start + 5 * 60_000 + 10_000)).toBe(10);
    expect(takeoverMinutesLeft(start, start + COMPUTER_HANDOFF_TIMEOUT_MS + 30_000)).toBe(0);
  });

  it('picks the best computer for takeover (handoffReason > non-browser > first own)', () => {
    const machineOnly = makeComputer({ id: 'c-machine', kind: 'machine' });
    const browser = makeComputer({ id: 'c-browser', kind: 'browser' });
    const desktop = makeComputer({ id: 'c-desktop', kind: 'desktop' });
    const waitingBrowser = makeComputer({
      id: 'c-browser-wait',
      kind: 'browser',
      handoffReason: 'login',
    });

    expect(takeoverComputer([machineOnly])).toBeNull();
    expect(takeoverComputer([machineOnly, browser, desktop])?.id).toBe('c-desktop');
    expect(takeoverComputer([machineOnly, browser, desktop, waitingBrowser])?.id).toBe(
      'c-browser-wait',
    );
    expect(takeoverComputer([machineOnly, browser])?.id).toBe('c-browser');
  });
});
