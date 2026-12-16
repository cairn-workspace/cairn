import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
  insertCoordinatorThread,
} from '../src/services/chief-store.js';
import { bootServer, postProject } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('coordinator channel greeting seeding', () => {
  test('seeds unscoped and scoped greetings once and falls back to Owner for blank names', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const blankDeps = { ...s.ctx, user: { ...s.ctx.user, displayName: '   ' } };
    const chiefRow = ensureChief(blankDeps, s.team.id);
    const { row: unscoped, created } = insertCoordinatorThread(blankDeps, chiefRow, null);
    expect(created).toBe(true);

    const reused = coordinatorThreadRow(blankDeps, chiefRow);
    expect(reused.id).toBe(unscoped.id);

    const first = s.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, unscoped.id))
      .all();
    expect(first).toHaveLength(1);
    expect(first[0]?.content).toMatchObject({
      kind: 'chief_notice',
      message: '你好，Owner。你想让我做什么？',
    });

    const projId = await postProject(s.app, 'Cairn');
    const namedDeps = { ...s.ctx, user: { ...s.ctx.user, displayName: ' Ian ' } };
    const { row: scoped } = insertCoordinatorThread(namedDeps, chiefRow, {
      id: projId,
      name: 'Cairn',
    });
    const second = s.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, scoped.id))
      .all();
    expect(second).toHaveLength(1);
    expect(second[0]?.content).toMatchObject({
      kind: 'chief_notice',
      message: 'Ian，你想在 Cairn 里做什么？',
    });
  });
});
