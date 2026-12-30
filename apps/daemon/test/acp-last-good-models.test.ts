import type { AcpReport } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mergeAcpReportPreservingLastGood } from '../src/runtime/oar/presence-capabilities.js';

describe('mergeAcpReportPreservingLastGood (#8203)', () => {
  const prevGood: AcpReport = {
    agents: [
      {
        id: 'doubao',
        name: 'Doubao',
        status: 'available',
        version: '2.42.1',
        models: [{ id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' }],
      },
    ],
  };

  test('preserves last-good models when transient ACP initialize timeout occurs', () => {
    const timedOut: AcpReport = {
      agents: [
        {
          id: 'doubao',
          name: 'Doubao',
          status: 'unavailable',
          error: 'the ACP agent did not answer initialize within 15000ms',
        },
      ],
    };
    const merged = mergeAcpReportPreservingLastGood(prevGood, timedOut);
    expect(merged.agents).toHaveLength(1);
    expect(merged.agents[0]?.status).toBe('available');
    if (merged.agents[0]?.status === 'available') {
      expect(merged.agents[0].models?.map((m) => m.id)).toEqual([
        'person-deepseek-v4-1-flash-261017',
      ]);
    }
  });

  test('does not preserve stale models when agent explicitly reports not_logged_in', () => {
    const loggedOut: AcpReport = {
      agents: [
        {
          id: 'doubao',
          name: 'Doubao',
          status: 'unavailable',
          authState: 'not_logged_in',
          error: 'doubao login required',
        },
      ],
    };
    const merged = mergeAcpReportPreservingLastGood(prevGood, loggedOut);
    expect(merged.agents[0]?.status).toBe('unavailable');
  });
});
