import { RETRY_PARKED_MARK, type StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { epochFailure } from '../src/runtime/oar/worker-dispatch-followup-epoch.js';

function fakeStore(records: Partial<StreamRecord>[]): OarStreamStore {
  const store: OarStreamStore = Object.create(OarStreamStore.prototype);
  store.readAll = () =>
    records.map((record, index) => ({
      sessionId: 's1',
      runEpoch: 1,
      oarSeq: index + 1,
      globalSeq: index + 1,
      at: 1000 + index,
      kind: 'error',
      payload: null,
      ...record,
    }));
  return store;
}

describe('oar/worker-dispatch-followup-epoch', () => {
  it('filters by runEpoch and error kind, extracting reason/message/detail and capping unknown cause at 80 chars', () => {
    const longMsg = 'm'.repeat(100);
    const store = fakeStore([
      { runEpoch: 1, kind: 'error', payload: { code: 'workspace_prepare_failed', reason: 'old' } },
      { runEpoch: 2, kind: 'lifecycle', payload: { code: 'workspace_prepare_failed' } },
      { runEpoch: 2, kind: 'error', payload: null },
      { runEpoch: 2, kind: 'error', payload: { detail: longMsg } },
    ]);

    expect(epochFailure(store, 's1', 2)).toEqual({
      deterministic: false,
      historyOnly: false,
      cause: `unknown:${'m'.repeat(80)}`,
    });
  });

  it('marks workspace_prepare_failed, RETRY_PARKED_MARK, and terminal runner_refused failures as deterministic', () => {
    expect(
      epochFailure(
        fakeStore([{ runEpoch: 3, kind: 'error', payload: { code: 'workspace_prepare_failed' } }]),
        's1',
        3,
      ).deterministic,
    ).toBe(true);

    expect(
      epochFailure(
        fakeStore([
          {
            runEpoch: 3,
            kind: 'error',
            payload: { message: `stopped ${RETRY_PARKED_MARK}` },
          },
        ]),
        's1',
        3,
      ).deterministic,
    ).toBe(true);

    expect(
      epochFailure(
        fakeStore([
          {
            runEpoch: 3,
            kind: 'error',
            payload: { event: 'runner_refused', failure: 'billing', reason: 'out of credit' },
          },
        ]),
        's1',
        3,
      ).deterministic,
    ).toBe(true);

    expect(
      epochFailure(
        fakeStore([
          {
            runEpoch: 3,
            kind: 'error',
            payload: { event: 'runner_refused', failure: 'transient_busy', reason: 'try again' },
          },
        ]),
        's1',
        3,
      ).deterministic,
    ).toBe(false);
  });

  it('classifies transient retryable causes without marking deterministic', () => {
    const res = epochFailure(
      fakeStore([{ runEpoch: 4, kind: 'error', payload: { reason: '429 rate limit exceeded' } }]),
      's1',
      4,
    );
    expect(res.deterministic).toBe(false);
    expect(res.cause).toBe('rate_limit');
  });
});
