import { describe, expect, it, vi } from 'vitest';
import {
  type AccountChangeRunnerDeps,
  runAccountChange,
} from '../src/engine/machine-oar-runner/account-change-helper.js';

function makeDeps(overrides?: {
  connectionId?: string | undefined;
  sendPresence?: (connectionId: string) => Promise<void>;
  accountChangeReply?: AccountChangeRunnerDeps['client']['accountChangeReply'];
}) {
  const machineLogs: string[] = [];
  const sendPresence = vi.fn(overrides?.sendPresence ?? (async () => undefined));
  const accountChangeReply = vi.fn(overrides?.accountChangeReply ?? (async () => ({ ok: true })));
  const controller = new AbortController();
  const deps: AccountChangeRunnerDeps = {
    logger: {
      machine(message: string) {
        machineLogs.push(message);
      },
    },
    presence: {
      getActiveConnectionId: () =>
        overrides && 'connectionId' in overrides ? overrides.connectionId : 'conn-1',
      sendPresence,
    },
    client: {
      accountChangeReply,
    },
    signal: controller.signal,
  };
  return { deps, machineLogs, sendPresence, accountChangeReply, signal: controller.signal };
}

describe('runAccountChange', () => {
  it('applies valid vendor change, sends presence, and replies with done', async () => {
    const { deps, sendPresence, accountChangeReply, signal, machineLogs } = makeDeps();
    const apply = vi.fn(async () => undefined);

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-1' }, 'switch', apply);

    expect(apply).toHaveBeenCalledWith('codex');
    expect(sendPresence).toHaveBeenCalledWith('conn-1');
    expect(accountChangeReply).toHaveBeenCalledWith(
      'req-1',
      { connectionId: 'conn-1', result: { status: 'done' } },
      signal,
    );
    expect(machineLogs).toEqual([]);
  });

  it('returns not-applied refusal when apply returns false', async () => {
    const { deps, accountChangeReply } = makeDeps();

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-2' }, 'remove', () => false);

    expect(accountChangeReply).toHaveBeenCalledWith(
      'req-2',
      {
        connectionId: 'conn-1',
        result: {
          status: 'refused',
          refusal: 'not-applied',
          detail: 'No such account on this runner.',
        },
      },
      deps.signal,
    );
  });

  it('refuses unsupported vendor and logs failure detail', async () => {
    const { deps, accountChangeReply, machineLogs } = makeDeps();
    const apply = vi.fn();

    await runAccountChange(
      deps,
      { vendor: 'unsupported-vendor', requestId: 'req-3' },
      'switch',
      apply,
    );

    expect(apply).not.toHaveBeenCalled();
    expect(machineLogs).toEqual([
      'account switch failed: unsupported-vendor accounts are not kept on runners',
    ]);
    expect(accountChangeReply).toHaveBeenCalledWith(
      'req-3',
      {
        connectionId: 'conn-1',
        result: expect.objectContaining({
          status: 'refused',
          detail: 'unsupported-vendor accounts are not kept on runners',
        }),
      },
      deps.signal,
    );
  });

  it('truncates long Error messages to 500 chars and stringifies non-Error throws', async () => {
    const { deps, accountChangeReply, machineLogs } = makeDeps();
    const longMsg = 'x'.repeat(650);

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-4' }, 'add', () => {
      throw new Error(longMsg);
    });

    expect(accountChangeReply.mock.calls[0]?.[1].result).toMatchObject({
      status: 'refused',
      detail: 'x'.repeat(500),
    });

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-5' }, 'add', () => {
      throw 'raw-boom';
    });

    expect(machineLogs.at(-1)).toBe('account add failed: raw-boom');
    expect(accountChangeReply.mock.calls[1]?.[1].result).toMatchObject({
      status: 'refused',
      detail: 'raw-boom',
    });
  });

  it('returns early without presence or reply when connectionId is undefined', async () => {
    const { deps, sendPresence, accountChangeReply } = makeDeps({ connectionId: undefined });

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-6' }, 'switch', () => true);

    expect(sendPresence).not.toHaveBeenCalled();
    expect(accountChangeReply).not.toHaveBeenCalled();
  });

  it('awaits presence before reply when awaitPresence is true and ignores presence errors', async () => {
    const order: string[] = [];
    const { deps } = makeDeps({
      sendPresence: async () => {
        await Promise.resolve();
        order.push('presence');
        throw new Error('presence lost');
      },
      accountChangeReply: async () => {
        order.push('reply');
        return { ok: true };
      },
    });

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-7' }, 'switch', () => true, {
      awaitPresence: true,
    });

    expect(order).toEqual(['presence', 'reply']);
  });

  it('does not block reply on presence when awaitPresence is false', async () => {
    let releasePresence!: () => void;
    const presenceGate = new Promise<void>((resolve) => {
      releasePresence = resolve;
    });
    const order: string[] = [];
    const { deps } = makeDeps({
      sendPresence: async () => {
        await presenceGate;
        order.push('presence');
      },
      accountChangeReply: async () => {
        order.push('reply');
        return { ok: true };
      },
    });

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-8' }, 'switch', () => true, {
      awaitPresence: false,
    });
    expect(order).toEqual(['reply']);
    releasePresence();
    await presenceGate;
  });

  it('skips accountChangeReply when requestId is omitted', async () => {
    const { deps, sendPresence, accountChangeReply } = makeDeps();

    await runAccountChange(deps, { vendor: 'codex' }, 'switch', () => true);

    expect(sendPresence).toHaveBeenCalledWith('conn-1');
    expect(accountChangeReply).not.toHaveBeenCalled();
  });

  it('logs confirmation failure when accountChangeReply rejects with Error or non-Error', async () => {
    const { deps, machineLogs } = makeDeps({
      accountChangeReply: async () => {
        throw new Error('network down');
      },
    });

    await runAccountChange(deps, { vendor: 'codex', requestId: 'req-9' }, 'remove', () => true);
    expect(machineLogs).toEqual(['account remove confirmation failed: network down']);

    const second = makeDeps({
      accountChangeReply: async () => {
        throw 42;
      },
    });
    await runAccountChange(
      second.deps,
      { vendor: 'codex', requestId: 'req-10' },
      'remove',
      () => true,
    );
    expect(second.machineLogs).toEqual(['account remove confirmation failed: 42']);
  });
});
