import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, project } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { steeredMessageScopes } from '../src/services/coordinator/coordinator-turns.js';
import { injectMemories, saveMemoryEntry } from '../src/services/memory/memory.js';
import { AGENT_ID, H, memoryRelay, registerChiefHarness } from './chief-harness.js';
import { postProject } from './helpers.js';

registerChiefHarness();

function seedMemory(title: string, content: string, projectId: string | null): { id: string } {
  const saved = saveMemoryEntry(H.s.db, {
    agentId: AGENT_ID,
    teamId: H.teamId,
    title,
    content,
    projectId,
    sourceTodoId: null,
    sourceBuildId: null,
  });
  if (!('id' in saved)) throw new Error('memory not saved');
  return saved;
}

describe('Coordinator memory is scoped by project (D74 P2)', () => {
  test('team-scope injection carries team-wide memories only', async () => {
    const other = await postProject(H.s.app, 'other');
    seedMemory('team rule', 'commits are English', null);
    seedMemory('demo rule', 'deploys go to the Mac', H.projectId);
    seedMemory('other rule', 'site uses a serif font', other);
    const prompt = injectMemories(H.s.db, { agentId: AGENT_ID, teamId: H.teamId, projectId: null })
      .map((m) => m.content)
      .join('\n');
    expect(prompt).toContain('team rule');
    expect(prompt).not.toContain('demo rule');
    expect(prompt).not.toContain('other rule');
  });

  test('an explicitly project-scoped file stays in that project', async () => {
    const saved = (await memoryRelay(
      'save_memory',
      { scope: H.projectId, file: 'scoped', content: 'only here' },
      { turnScopeProjectId: H.projectId },
    )) as { scope: string };
    expect(saved.scope).toBe(H.projectId);
  });

  test('writing an archived project scope is refused', async () => {
    H.s.db.update(project).set({ archivedAt: nowMs() }).where(eq(project.id, H.projectId)).run();
    await expect(
      memoryRelay(
        'save_memory',
        { scope: H.projectId, file: 'late', content: 'after archive' },
        { turnScopeProjectId: H.projectId },
      ),
    ).rejects.toThrow(/archived/);
  });

  test('a memory saved in an unscoped turn stays team-wide', async () => {
    const saved = (await memoryRelay('save_memory', {
      scope: 'team',
      file: 'team',
      content: 'everywhere',
    })) as {
      scope: string;
    };
    expect(saved.scope).toBe('team');
  });

  test('an explicit scope wins over the turn scope', async () => {
    const other = await postProject(H.s.app, 'other');
    const saved = (await memoryRelay(
      'save_memory',
      { file: 'other', content: 'for other', scope: other },
      { turnScopeProjectId: H.projectId },
    )) as { scope: string };
    expect(saved.scope).toBe(other);
  });
});

describe('save_memory scope (D74 P2)', () => {
  test('save_memory requires an explicit scope', async () => {
    await expect(
      memoryRelay(
        'save_memory',
        { file: 'ambiguous', content: 'which project?' },
        { turnScopeProjectId: H.projectId },
      ),
    ).rejects.toThrow(/scope/);
    const other = await postProject(H.s.app, 'other');
    const saved = (await memoryRelay(
      'save_memory',
      { file: 'explicit', content: 'for other', scope: other },
      { turnScopeProjectId: H.projectId },
    )) as { scope: string };
    expect(saved.scope).toBe(other);
  });
});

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
