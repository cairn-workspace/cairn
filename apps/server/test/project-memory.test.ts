import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { composeChiefSystemPrompt } from '../src/services/chief.js';
import { saveMemoryEntry } from '../src/services/memory.js';
import { AGENT_ID, H, registerChiefHarness, relay, toolDeps } from './chief-harness.js';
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
  test('the Coordinator system prompt carries team-wide memories only', async () => {
    const other = await postProject(H.s.app, 'other');
    seedMemory('team rule', 'commits are English', null);
    seedMemory('demo rule', 'deploys go to the Mac', H.projectId);
    seedMemory('other rule', 'site uses a serif font', other);
    const prompt = composeChiefSystemPrompt(toolDeps(), H.teamId);
    expect(prompt).toContain('team rule');
    expect(prompt).not.toContain('demo rule');
    expect(prompt).not.toContain('other rule');
  });

  test('an explicitly project-scoped file stays in that project', async () => {
    const saved = (await relay(
      'save_memory',
      { scope: H.projectId, file: 'scoped', content: 'only here' },
      { turnScopeProjectId: H.projectId },
    )) as { scope: string };
    expect(saved.scope).toBe(H.projectId);
  });

  test('writing an archived project scope is refused', async () => {
    H.s.db.update(project).set({ archivedAt: nowMs() }).where(eq(project.id, H.projectId)).run();
    await expect(
      relay(
        'save_memory',
        { scope: H.projectId, file: 'late', content: 'after archive' },
        { turnScopeProjectId: H.projectId },
      ),
    ).rejects.toThrow(/archived/);
  });

  test('a memory saved in an unscoped turn stays team-wide', async () => {
    const saved = (await relay('save_memory', {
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
    const saved = (await relay(
      'save_memory',
      { file: 'other', content: 'for other', scope: other },
      { turnScopeProjectId: H.projectId },
    )) as { scope: string };
    expect(saved.scope).toBe(other);
  });
});
