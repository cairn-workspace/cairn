import { describe, expect, it } from 'vitest';
import {
  CAIRN_WORKER_DELIVERY_INSTRUCTIONS,
  OarWorkerControl,
  runtimeInputIdForClientMessage,
  VERIFIER_DISALLOWED_TOOLS,
  VERIFIER_READONLY_TOOLS,
} from '../src/engine/adapter-control.js';

describe('adapter-control', () => {
  it('exposes verifier readonly tools and deterministic client message input ids', () => {
    expect(VERIFIER_READONLY_TOOLS).toBe(VERIFIER_DISALLOWED_TOOLS);
    expect(VERIFIER_DISALLOWED_TOOLS).toContain('Write');
    expect(CAIRN_WORKER_DELIVERY_INSTRUCTIONS.length).toBeGreaterThan(20);
    const id1 = runtimeInputIdForClientMessage('msg-1');
    const id2 = runtimeInputIdForClientMessage('msg-1');
    const id3 = runtimeInputIdForClientMessage('msg-2');
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it('rejects control actions after OarWorkerControl closes', async () => {
    const control = new OarWorkerControl();
    control.stopClosed();
    await expect(control.stopTask('t1')).rejects.toThrow(/does not support stopping/);
  });

  it('settles pending abort and dispose promises when closed without attaching a session', async () => {
    const control = new OarWorkerControl();
    const abortPromise = control.abort();
    const disposePromise = control.dispose();
    control.settleUnattached();
    await expect(abortPromise).resolves.toEqual({ kind: 'accepted' });
    await expect(disposePromise).resolves.toBeUndefined();
  });
});
