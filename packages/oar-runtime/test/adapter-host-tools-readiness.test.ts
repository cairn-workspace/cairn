import { describe, expect, test } from 'vitest';
import {
  ensureHostToolsReadyAfterOpen,
  type HostToolsReadinessProbe,
  HostToolsUnavailableError,
} from '../src/engine/adapter-host-tools-readiness.js';
import { classifyOarFailureClass, type OarStreamRecordPart } from '../src/engine/stream-mapper.js';

describe('ensureHostToolsReadyAfterOpen', () => {
  test('passes through with zero reopens when tools/list completes before open resolves', async () => {
    let clock = 1000;
    let toolsReadyAt: number | null = null;
    let openCount = 0;
    let reopenCount = 0;
    let disposeCount = 0;
    const lifecycleParts: OarStreamRecordPart[] = [];
    const readiness: HostToolsReadinessProbe = {
      resetOpenReadiness: () => {
        toolsReadyAt = null;
      },
      lastToolsListCompletedAt: () => toolsReadyAt,
    };

    const session = await ensureHostToolsReadyAfterOpen({
      readiness,
      now: () => clock,
      openAttempt: async () => {
        openCount += 1;
        clock += 200;
        toolsReadyAt = clock;
        clock += 50;
        return { id: 'rt-1' };
      },
      reopenAttempt: async () => {
        reopenCount += 1;
        return { id: 'rt-2' };
      },
      disposeSession: async () => {
        disposeCount += 1;
      },
      onLifecyclePart: (part) => lifecycleParts.push(part),
    });

    expect(session.id).toBe('rt-1');
    expect(openCount).toBe(1);
    expect(reopenCount).toBe(0);
    expect(disposeCount).toBe(0);
    expect(lifecycleParts).toHaveLength(0);
  });

  test('disposes and reopens once when first open resolves before late tools/list', async () => {
    let clock = 2000;
    let toolsReadyAt: number | null = null;
    const disposed: string[] = [];
    const lifecycleParts: OarStreamRecordPart[] = [];
    const readiness: HostToolsReadinessProbe = {
      resetOpenReadiness: () => {
        toolsReadyAt = null;
      },
      lastToolsListCompletedAt: () => toolsReadyAt,
    };

    const session = await ensureHostToolsReadyAfterOpen({
      readiness,
      now: () => clock,
      openAttempt: async () => {
        clock += 10_000;
        return { id: 'rt-late-1' };
      },
      reopenAttempt: async (previous) => {
        expect(previous.id).toBe('rt-late-1');
        clock += 500;
        toolsReadyAt = clock;
        clock += 50;
        return { id: 'rt-late-1' };
      },
      disposeSession: async (s) => {
        disposed.push(s.id);
      },
      onLifecyclePart: (part) => lifecycleParts.push(part),
    });

    expect(session.id).toBe('rt-late-1');
    expect(disposed).toEqual(['rt-late-1']);
    expect(lifecycleParts).toHaveLength(1);
    expect(lifecycleParts[0]?.payload).toMatchObject({
      event: 'host_tools_reopen_retry',
      outcome: 'retrying',
      reason: 'mcp_preload_not_ready',
      runtimeSessionId: 'rt-late-1',
    });
  });

  test('emits host_tools_unavailable and throws retryable error when both attempts miss tools/list', async () => {
    let clock = 3000;
    let toolsReadyAt: number | null = null;
    const disposed: string[] = [];
    const lifecycleParts: OarStreamRecordPart[] = [];
    const readiness: HostToolsReadinessProbe = {
      resetOpenReadiness: () => {
        toolsReadyAt = null;
      },
      lastToolsListCompletedAt: () => toolsReadyAt,
    };

    await expect(
      ensureHostToolsReadyAfterOpen({
        readiness,
        now: () => clock,
        openAttempt: async () => {
          clock += 10_000;
          return { id: 'rt-fail-1' };
        },
        reopenAttempt: async () => {
          clock += 10_000;
          toolsReadyAt = clock + 6_000;
          return { id: 'rt-fail-2' };
        },
        disposeSession: async (s) => {
          disposed.push(s.id);
        },
        onLifecyclePart: (part) => lifecycleParts.push(part),
      }),
    ).rejects.toBeInstanceOf(HostToolsUnavailableError);

    expect(disposed).toEqual(['rt-fail-1', 'rt-fail-2']);
    expect(lifecycleParts.map((p) => (p.payload as { event?: string }).event)).toEqual([
      'host_tools_reopen_retry',
      'host_tools_unavailable',
    ]);
    expect(lifecycleParts[1]?.payload).toMatchObject({
      event: 'host_tools_unavailable',
      outcome: 'failed',
      reason: 'mcp_preload_not_ready',
      runtimeSessionId: 'rt-fail-2',
    });
    expect(
      classifyOarFailureClass({
        code: 'host_tools_unavailable',
        reason: 'host_tools_unavailable: mcp_preload_not_ready',
      }),
    ).toBe('runtime_exited');
  });

  test('skips readiness gate completely when no hostToolsBridge readiness probe is configured', async () => {
    let reopenCount = 0;
    const session = await ensureHostToolsReadyAfterOpen({
      readiness: undefined,
      openAttempt: async () => ({ id: 'rt-plain' }),
      reopenAttempt: async () => {
        reopenCount += 1;
        return { id: 'rt-unused' };
      },
      disposeSession: async () => {},
      onLifecyclePart: () => {},
    });
    expect(session.id).toBe('rt-plain');
    expect(reopenCount).toBe(0);
  });
});
