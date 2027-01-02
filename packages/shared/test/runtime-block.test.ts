import { describe, expect, it } from 'vitest';
import {
  type RuntimeBlock,
  runtimeBlockSchema,
  sameRuntimeBlock,
} from '../src/protocol/runtime-block.js';

describe('protocol/runtime-block', () => {
  it('validates signed_out and not_installed discriminated union variants and rejects malformed blocks', () => {
    const signedOut: RuntimeBlock = {
      reason: 'signed_out',
      machineId: 'm1',
      machineName: 'Mac mini',
      vendor: 'claude',
      signInAgainAccountId: 'acc-1',
    };
    const notInstalled: RuntimeBlock = {
      reason: 'not_installed',
      machineId: 'm1',
      machineName: 'Mac mini',
      vendor: 'claude',
      runtime: 'claude',
    };

    expect(runtimeBlockSchema.parse(signedOut)).toEqual(signedOut);
    expect(runtimeBlockSchema.parse(notInstalled)).toEqual(notInstalled);
    expect(
      runtimeBlockSchema.safeParse({
        reason: 'not_installed',
        machineId: 'm1',
        machineName: 'Mac mini',
        vendor: 'claude',
      }).success,
    ).toBe(false);
    expect(
      runtimeBlockSchema.safeParse({
        reason: 'signed_out',
        machineId: '',
        machineName: 'Mac mini',
        vendor: 'claude',
      }).success,
    ).toBe(false);
  });

  it('compares runtime blocks by reason, machineId, and vendor', () => {
    const a: Extract<RuntimeBlock, { reason: 'signed_out' }> = {
      reason: 'signed_out',
      machineId: 'm1',
      machineName: 'Host A',
      vendor: 'codex',
    };
    expect(
      sameRuntimeBlock(a, { ...a, machineName: 'Host B', signInAgainAccountId: 'acc-2' }),
    ).toBe(true);
    expect(sameRuntimeBlock(a, { ...a, machineId: 'm2' })).toBe(false);
    expect(sameRuntimeBlock(a, { ...a, vendor: 'claude' })).toBe(false);
    expect(
      sameRuntimeBlock(a, {
        reason: 'not_installed',
        machineId: 'm1',
        machineName: 'Host A',
        vendor: 'codex',
        runtime: 'codex',
      }),
    ).toBe(false);
  });
});
