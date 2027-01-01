import type { RawEvent } from '@cairn/oar-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calledToolLately,
  NO_TOOLS_ERROR,
  probeCoordinatorToolAccess,
  TOOL_CALL_VOUCHES_MS,
  type ToolAccessProbeSession,
} from '../src/runtime/coordinator/oar-coordinator-supervisor/tool-access-probe.js';

function makeSession(overrides: {
  toolCallAt?: number | null;
  promptImpl?: () => Promise<{ kind: string }>;
  waitForIdleImpl?: () => Promise<void>;
}): { session: ToolAccessProbeSession; rawEventListeners: Set<(record: RawEvent) => void> } {
  const rawEventListeners = new Set<(record: RawEvent) => void>();
  const session: ToolAccessProbeSession = {
    toolCallAt: overrides.toolCallAt ?? null,
    rawEventListeners,
    live: {
      prompt: overrides.promptImpl ?? (async () => ({ kind: 'accepted' })),
      waitForIdle: overrides.waitForIdleImpl ?? (async () => {}),
    },
  };
  return { session, rawEventListeners };
}

describe('coordinator tool-access-probe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('checks null, active window, and exact expiry boundary in calledToolLately', () => {
    const base = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(base);
    expect(calledToolLately({ toolCallAt: null })).toBe(false);
    expect(calledToolLately({ toolCallAt: base - TOOL_CALL_VOUCHES_MS + 1 })).toBe(true);
    expect(calledToolLately({ toolCallAt: base - TOOL_CALL_VOUCHES_MS })).toBe(false);
    expect(NO_TOOLS_ERROR).toContain('quota:');
  });

  it('returns false immediately when signal is already aborted', async () => {
    const promptSpy = vi.fn(async () => ({ kind: 'accepted' }));
    const { session, rawEventListeners } = makeSession({ promptImpl: promptSpy });
    const controller = new AbortController();
    controller.abort();
    expect(await probeCoordinatorToolAccess(session, controller.signal)).toBe(false);
    expect(promptSpy).not.toHaveBeenCalled();
    expect(rawEventListeners.size).toBe(0);
  });

  it('returns true when root frame emits tool_call_started before turn_ended and cleans up listener', async () => {
    const controller = new AbortController();
    const { session, rawEventListeners } = makeSession({
      promptImpl: async () => {
        const frame: RawEvent = {
          kind: 'frame',
          sessionId: 's1',
          agentPath: [],
          seq: 1,
          receivedAt: 1,
          body: {
            type: 'frame',
            native: null,
            events: [
              { kind: 'tool_call_started', callId: 'c1', tool: 'ls', toolName: 'ls', input: '{}' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        };
        for (const fn of rawEventListeners) fn(frame);
        return { kind: 'accepted' };
      },
    });
    expect(await probeCoordinatorToolAccess(session, controller.signal)).toBe(true);
    expect(rawEventListeners.size).toBe(0);
  });

  it('ignores non-root agentPath tool calls and resolves false on response exited', async () => {
    const controller = new AbortController();
    const { session, rawEventListeners } = makeSession({
      promptImpl: async () => {
        const subFrame: RawEvent = {
          kind: 'frame',
          sessionId: 's1',
          agentPath: ['sub-1'],
          seq: 1,
          receivedAt: 1,
          body: {
            type: 'frame',
            native: null,
            events: [
              { kind: 'tool_call_started', callId: 'c1', tool: 'ls', toolName: 'ls', input: '{}' },
            ],
          },
        };
        const exitResp: RawEvent = {
          kind: 'response',
          requestId: 'r1',
          sessionId: 's1',
          agentPath: [],
          seq: 2,
          receivedAt: 2,
          body: { kind: 'exited', code: 0 },
        };
        for (const fn of rawEventListeners) {
          fn(subFrame);
          fn(exitResp);
        }
        return { kind: 'accepted' };
      },
    });
    expect(await probeCoordinatorToolAccess(session, controller.signal)).toBe(false);
    expect(rawEventListeners.size).toBe(0);
  });

  it('returns false when prompt is rejected or throws', async () => {
    const controller = new AbortController();
    const rejected = makeSession({ promptImpl: async () => ({ kind: 'rejected' }) });
    expect(await probeCoordinatorToolAccess(rejected.session, controller.signal)).toBe(false);
    expect(rejected.rawEventListeners.size).toBe(0);

    const throwing = makeSession({
      promptImpl: async () => {
        throw new Error('boom');
      },
    });
    expect(await probeCoordinatorToolAccess(throwing.session, controller.signal)).toBe(false);
    expect(throwing.rawEventListeners.size).toBe(0);
  });
});
