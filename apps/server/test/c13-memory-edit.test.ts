import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory, memoryEdit, project } from '../src/db/schema.js';
import { memoryDocumentVersion } from '../src/services/memory/memory.js';
import { executeMemoryDocumentTool } from '../src/services/memory/memory-documents.js';
import {
  executeMemoryEditTool,
  stopMemoryEdit,
  submitMemoryEdit,
} from '../src/services/memory/memory-edit.js';
import { AGENT_ID, H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

const owner = () => ({ agentId: AGENT_ID, teamId: H.teamId, projectId: null as string | null });

test('stopMemoryEdit signals coordinator immediately and blocks post-stop memory writeback', () => {
  executeMemoryDocumentTool(H.s.db, owner(), 'save_memory', {
    scope: 'team',
    file: 'notes',
    content: 'original content',
  });
  const doc = H.s.db
    .select()
    .from(agentMemory)
    .where(and(eq(agentMemory.title, 'notes'), eq(agentMemory.teamId, H.teamId)))
    .get()!;
  const baseVersion = memoryDocumentVersion(doc);

  const edit = submitMemoryEdit(toolDeps(), H.teamId, { text: 'overwrite notes' });

  const stopped = stopMemoryEdit(toolDeps(), H.teamId, edit.id);
  expect(stopped.status).toBe('stopped');

  expect(() =>
    executeMemoryEditTool(H.s.db, owner(), edit.id, 'late-call', 'update_memory', {
      scope: 'team',
      file: 'notes',
      content: 'corrupted after stop',
      baseVersion,
    }),
  ).toThrow(/409|stopped|stopping/);

  const after = H.s.db
    .select()
    .from(agentMemory)
    .where(and(eq(agentMemory.title, 'notes'), eq(agentMemory.teamId, H.teamId)))
    .get()!;
  expect(after.content).toBe('original content');
});

test('submitMemoryEdit does not auto-continue an awaiting_input edit from another project', () => {
  H.s.db
    .insert(project)
    .values([
      { id: 'proj-a', teamId: H.teamId, name: 'Project A' },
      { id: 'proj-b', teamId: H.teamId, name: 'Project B' },
    ])
    .run();

  const editA = submitMemoryEdit(toolDeps(), H.teamId, {
    text: 'edit A',
    projectId: 'proj-a',
  });
  H.s.db
    .update(memoryEdit)
    .set({ status: 'awaiting_input' })
    .where(eq(memoryEdit.id, editA.id))
    .run();

  const editB = submitMemoryEdit(toolDeps(), H.teamId, {
    text: 'edit B',
    projectId: 'proj-b',
  });
  expect(editB.id).not.toBe(editA.id);
  expect(editB.projectId).toBe('proj-b');
});
