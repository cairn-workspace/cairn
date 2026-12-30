import { describe, expect, it, vi } from 'vitest';
import { OarWorkerControl } from '../src/engine/adapter-control.js';
import { OarWorkerLifecycle, type WorkerSessionHandle } from '../src/engine/lifecycle.js';

describe('OarWorkerLifecycle & OarWorkerControl hot-loop and idle reclamation invariants', () => {
  it('skips redundant persist and spool trim syscalls on no-op ack when buffer is already empty', () => {
    const persist = vi.fn();
    const trim = vi.fn();
    const append = vi.fn();
    const discard = vi.fn();
    const handle: WorkerSessionHandle = {
      nativeSessionId: 'native-noop-1',
      dispose: vi.fn(async () => {}),
    };
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'sess-noop-1',
      handle,
      persist,
      unackedSpool: { append, trim, discard },
    });

    lifecycle.enqueue([{ at: 1, kind: 'assistant', payload: { text: 'a' } }]);
    lifecycle.ack(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 50; i += 1) {
      lifecycle.ack(1);
    }
    expect(persist).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledTimes(1);
  });

  it('tracks warmIdleSince on OarWorkerControl when toggling warm-idle state', () => {
    const control = new OarWorkerControl();
    expect(control.warmIdle).toBe(false);
    expect((control as { warmIdleSince?: number }).warmIdleSince).toBeUndefined();

    control.setWarmIdle(true);
    expect(control.warmIdle).toBe(true);
    expect(typeof (control as { warmIdleSince?: number }).warmIdleSince).toBe('number');

    control.setWarmIdle(false);
    expect(control.warmIdle).toBe(false);
    expect((control as { warmIdleSince?: number }).warmIdleSince).toBeUndefined();
  });
});
