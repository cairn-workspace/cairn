import { SSE_EVENT_TYPES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { insertMachine, openStream, req, seedTaskModel } from './helpers.js';
import { bootStreamServer as bootServer } from './sse-fixture.js';

describe('team stream monotonic teamSeq', () => {
  test('hello carries current teamSeq and 50 consecutive team events carry strictly monotonic teamSeq', async () => {
    const s = bootServer({ pingIntervalMs: 5000 });
    insertMachine(s);
    seedTaskModel(s);
    const stream = await openStream(s.app, s.team.id);
    try {
      const hello = (await stream.next((ev) => ev.type === 'hello')) as {
        type: string;
        connectionId: string;
        teamSeq?: number;
      };
      expect(typeof hello.teamSeq).toBe('number');

      const project = (await (
        await req(s.app, 'POST', '/api/projects', { name: 'seq-demo' })
      ).json()) as { id: string };
      await req(s.app, 'POST', `/api/projects/${project.id}/todos`, {
        title: 'seq-task',
        spec: '',
      });
      const todoEv = (await stream.next((ev) => ev.type === 'todo')) as { teamSeq?: number };
      expect(typeof todoEv.teamSeq).toBe('number');
      expect((todoEv.teamSeq ?? 0) > (hello.teamSeq ?? 0)).toBe(true);
      expect(todoEv).not.toHaveProperty('seq');

      let expectedSeq = (todoEv.teamSeq ?? 0) + 1;
      for (let i = 0; i < 50; i += 1) {
        s.hub.publish(s.team.id, () => ({ type: SSE_EVENT_TYPES.sessionUpdated, idx: i }));
        const ev = (await stream.next(
          (e) => e.type === SSE_EVENT_TYPES.sessionUpdated && e.idx === i,
        )) as { teamSeq?: number };
        expect(ev.teamSeq).toBe(expectedSeq);
        expect(ev).not.toHaveProperty('seq');
        expectedSeq += 1;
      }
      expect(s.hub.currentSeq(s.team.id)).toBe(expectedSeq - 1);
    } finally {
      await stream.close();
    }
  });
});
