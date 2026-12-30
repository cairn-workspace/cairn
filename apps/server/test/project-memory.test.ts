import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { steeredMessageScopes } from '../src/services/coordinator/coordinator-turns.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { postProject } from './helpers.js';

registerChiefHarness();

describe('a turn that was steered into another project (D74 P2)', () => {
  test('only a consumed steer from another project is reported, not a queued one', async () => {
    const other = await postProject(H.s.app, 'other');
    const turn = { id: 'turn-a', buildId: H.threadId } as never;
    const message = (id: string, projectId: string | null) =>
      H.s.db
        .insert(chiefMessage)
        .values({ id, threadId: H.threadId, role: 'user', content: id, projectId, createdAt: 1 })
        .run();
    const steer = (id: string, state: 'pending' | 'consumed') =>
      H.s.db
        .insert(coordinatorInput)
        .values({
          id: `${id}-input`,
          threadId: H.threadId,
          stepId: 'turn-a',
          kind: 'steer',
          state,
          entryId: state === 'consumed' ? `${id}-entry` : null,
          ownerMessageIds: [id],
          content: id,
          createdAt: 1,
        })
        .run();
    expect(steeredMessageScopes(H.s.db, turn)).toEqual([]);
    message('queued-other', other);
    steer('queued-other', 'pending');
    expect(steeredMessageScopes(H.s.db, turn)).toEqual([]);
    message('other-project', other);
    steer('other-project', 'consumed');
    expect(steeredMessageScopes(H.s.db, turn)).toEqual([other]);
  });
});
