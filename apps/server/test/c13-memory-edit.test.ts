import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { memoryEdit, project } from '../src/db/schema.js';
import { submitMemoryEdit } from '../src/services/memory/memory-edit.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

test('submitMemoryEdit does not auto-continue an awaiting_input edit from another project', () => {
  H.s.db
    .insert(project)
    .values([
      { id: 'proj-a', teamId: H.teamId, name: 'Project A' },
      { id: 'proj-b', teamId: H.teamId, name: 'Project B' },
    ])
    .run();

  const editA = submitMemoryEdit(toolDeps(), H.teamId, { text: 'edit A', projectId: 'proj-a' });
  H.s.db
    .update(memoryEdit)
    .set({ status: 'awaiting_input' })
    .where(eq(memoryEdit.id, editA.id))
    .run();

  const editB = submitMemoryEdit(toolDeps(), H.teamId, { text: 'edit B', projectId: 'proj-b' });
  expect(editB.id).not.toBe(editA.id);
  expect(editB.projectId).toBe('proj-b');
});
