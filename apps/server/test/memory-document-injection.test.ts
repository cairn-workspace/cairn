import { MEMORY_VERIFY_NOTE, TOOL_NAMES } from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import {
  foldMemoryIndexes,
  injectMemories,
  injectMemoryDocuments,
  listStoredMemoryEntries,
} from '../src/services/memory/memory.js';
import { projectTurnContextTraced } from '../src/services/projects/project-instructions.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const teamScope = () => ({ agentId: AGENT_ID, teamId: H.teamId, projectId: null });
function put(
  id: string,
  content: string,
  projectId: string | null = null,
  over: Partial<typeof agentMemory.$inferInsert> = {},
) {
  H.s.db
    .insert(agentMemory)
    .values({
      id: `${projectId ?? 'team'}:${id}`,
      content,
      title: id,
      agentId: AGENT_ID,
      teamId: H.teamId,
      projectId,
      createdAt: 1,
      updatedAt: 1,
      ...over,
    })
    .run();
}
function seed(projectId: string | null = null) {
  for (let i = 0; i < 205; i++) put(`line-${i}`, `first-${i}\nFILE-BODY-${i}`, projectId);
  foldMemoryIndexes(H.s.db);
}
function check(text: string) {
  expect(text).toContain('MEMORY.md');
  expect(text).toContain('first-0');
  expect(text).toContain('first-199');
  expect(text).not.toContain('first-200');
  expect(text).not.toContain('FILE-BODY');
  expect(text).toContain('MEMORY.md lines not loaded: 5');
  expect(text).toContain('In a normal turn');
  expect(text).toContain(TOOL_NAMES.memorySearch);
  expect(text).toContain(TOOL_NAMES.memoryWrite);
  expect(text).not.toContain('update_memory');
  expect(text).not.toContain('delete_memory');
}
const paths = ['project', 'worker'] as const;
function injectedTexts(path: (typeof paths)[number]) {
  if (path === 'project')
    return [projectTurnContextTraced(H.s.db, { ...teamScope(), projectId: H.projectId })!.text];
  const memories = injectMemories(H.s.db, { ...teamScope(), projectId: H.projectId });
  return memories.filter((m) => m.title === 'MEMORY.md').map((m) => `${m.title}\n${m.content}`);
}
test.each(paths)(
  'section 4: %s loads bounded indexes without file bodies or other scopes',
  (path) => {
    seed(path === 'project' ? H.projectId : null);
    if (path === 'worker') seed(H.projectId);
    if (path === 'project') put('team-only', 'TEAM-ONLY');
    const texts = injectedTexts(path);
    expect(texts).toHaveLength(path === 'worker' ? 2 : 1);
    for (const text of texts) {
      check(text);
      expect(text).not.toContain('TEAM-ONLY');
    }
  },
);

test('project memory in a Coordinator turn tells it to check the repository first', () => {
  const traced = projectTurnContextTraced(H.s.db, { ...teamScope(), projectId: H.projectId });
  expect(traced?.text).toContain(MEMORY_VERIFY_NOTE);
});

test('empty injection ensures one persisted index', () => {
  const scope = { ...teamScope(), threadId: H.threadId };
  injectMemories(H.s.db, scope);
  injectMemories(H.s.db, scope);
  const indexes = listStoredMemoryEntries(H.s.db, scope).filter((m) => m.layer === 'core');
  expect(indexes.map((m) => [m.title, m.content, m.threadId])).toEqual([['MEMORY.md', '', null]]);
});
test.each(paths)(
  '%s injection stops at the byte bound without splitting UTF-8 or rejecting stored text',
  (path) => {
    const projectId = path === 'project' ? H.projectId : null;
    put('bytes', '汉'.repeat(10_000), projectId);
    foldMemoryIndexes(H.s.db);
    const text = injectedTexts(path)[0]!;
    expect(text).toContain('MEMORY.md lines not loaded: 1');
    expect(text).not.toContain('\ufffd');
    const loaded = text.slice(text.indexOf('- bytes：'), text.indexOf('\n(MEMORY.md lines'));
    expect(Buffer.byteLength(loaded)).toBeLessThanOrEqual(25 * 1024);
    expect(Buffer.byteLength(loaded)).toBeGreaterThan(25 * 1024 - 3);
    expect(
      listStoredMemoryEntries(H.s.db, { agentId: AGENT_ID, teamId: H.teamId })[0]!.content,
    ).toContain('汉'.repeat(10_000));
  },
);

test('empty project and independent scopes get distinct persisted revisions without leaking author memory', () => {
  put('author', 'AUTHOR');
  const scope = { agentId: AGENT_ID, teamId: H.teamId, projectId: H.projectId, teamScoped: false };
  const first = injectMemoryDocuments(H.s.db, scope);
  const second = injectMemoryDocuments(H.s.db, scope);
  expect(first.memories).toHaveLength(2);
  expect(first.memories).toEqual(second.memories);
  expect(new Set(first.memories.map((m) => m.baseVersion)).size).toBe(2);
  expect(first.memories.every((m) => m.content === '' && m.baseVersion)).toBe(true);
});
test('initialization failure propagates and rolls back instead of returning synthetic memory', () => {
  H.s.db.run(sql`CREATE TRIGGER reject_index BEFORE INSERT ON agent_memory
    WHEN NEW.title = 'MEMORY.md' BEGIN SELECT RAISE(ABORT, 'index initialization failed'); END`);
  expect(() => injectMemories(H.s.db, teamScope())).toThrow('index initialization failed');
  expect(H.s.db.select().from(agentMemory).all()).toEqual([]);
});
