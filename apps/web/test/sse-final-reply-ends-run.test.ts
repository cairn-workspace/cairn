import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { endThreadRun } from '../src/api/sse.js';

describe('final reply landing ends the thread run in the same cache patch', () => {
  it('clears activeRun for the named thread only', () => {
    const qc = new QueryClient();
    qc.setQueryData(['chiefThreads', 't1'], [
      { id: 'a', activeRun: { phase: 'chief' } },
      { id: 'b', activeRun: { phase: 'chief' } },
    ]);
    endThreadRun(qc, 't1', 'a');
    expect(qc.getQueryData<{ id: string; activeRun: unknown }[]>(['chiefThreads', 't1'])).toEqual([
      { id: 'a', activeRun: null },
      { id: 'b', activeRun: { phase: 'chief' } },
    ]);
  });
});
