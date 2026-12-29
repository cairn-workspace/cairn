import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory, teamMemoryEntry } from '../src/db/schema.js';
import { ensureMemoryIndex } from '../src/services/memory/memory.js';
import { executeMemoryDocumentTool } from '../src/services/memory/memory-documents.js';
import { deleteProject } from '../src/services/projects/projects.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { listStoredMemoryEntries } from './memory-corrections-harness.js';

registerChiefHarness();

type Document = {
  file: string;
  scope: string;
  baseVersion: string;
  content: string;
  id: string;
  indexBaseVersion?: string;
  reminder?: string;
};
type Listing = { documents: Document[] };
const owner = () => ({ teamId: H.teamId, agentId: AGENT_ID, projectId: null });
const paths = ['Coordinator', 'worker'] as const;
async function call(
  path: (typeof paths)[number],
  name: string,
  params: Record<string, unknown>,
  projectId: string | null = null,
) {
  return executeMemoryDocumentTool(
    H.s.db,
    {
      ...owner(),
      projectId: path === 'worker' ? H.projectId : projectId,
      workerScope: path === 'worker',
    },
    name,
    params,
  );
}
const relay = (name: string, params: Record<string, unknown>) => call('Coordinator', name, params);
async function read(path: (typeof paths)[number], file = 'MEMORY.md', scope = 'team') {
  return (await call(path, 'memories', { scope, file })) as Document;
}

function seed(rows: Pick<typeof agentMemory.$inferInsert, 'id' | 'title' | 'content' | 'layer'>[]) {
  const values = rows.map((row, i) => ({
    ...owner(),
    createdAt: i + 1,
    updatedAt: i + 1,
    layer: 'searchable' as const,
    ...row,
  }));
  H.s.db.insert(agentMemory).values(values).run();
}

async function writeIndex(scope: string, content: string) {
  const { baseVersion } = await read('Coordinator', 'MEMORY.md', scope);
  return relay('update_memory', { scope, file: 'MEMORY.md', baseVersion, content });
}

test.each(paths)('section 4 %s document mutations', async (path) => {
  const operate = async (
    name: string,
    params: Record<string, unknown>,
    scope = 'team',
    file = 'lesson.md',
  ) => (await call(path, name, { scope, file, ...params })) as Document;
  expect(await read(path)).toMatchObject({ file: 'MEMORY.md', content: '' });
  const created = await operate('save_memory', { content: 'first\nmore' });
  const updated = await operate('update_memory', {
    baseVersion: created.baseVersion,
    old_str: 'first',
    new_str: 'second',
  });
  expect(updated.content).toBe('second\nmore');
  const snapshot = H.s.db.select().from(agentMemory).all();
  for (const [name, params, status] of [
    ['delete_memory', { baseVersion: created.baseVersion }, 409],
    ['update_memory', { content: 'missing base' }, 400],
    ['delete_memory', {}, 400],
    ['save_memory', { content: 'occupied' }, 409],
  ] as const) {
    await expect(operate(name, params)).rejects.toMatchObject({ status });
    expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
  }
  for (const [old_str, message] of [
    ['absent', 'not found verbatim'],
    ['o', 'multiple occurrences'],
  ])
    await expect(
      operate('update_memory', { baseVersion: updated.baseVersion, old_str, new_str: '' }),
    ).rejects.toThrow(message);
  await operate('save_memory', { content: 'keep destination' }, H.projectId, 'taken.md');
  for (const change of [{ renameTo: 'MEMORY.md' }, { moveTo: H.projectId, renameTo: 'taken.md' }]) {
    await expect(
      operate('update_memory', { baseVersion: updated.baseVersion, ...change }),
    ).rejects.toMatchObject({ status: change.renameTo === 'MEMORY.md' ? 400 : 409 });
    expect((await read(path, 'lesson.md')).baseVersion).toBe(updated.baseVersion);
  }
  const moved = await operate('update_memory', {
    baseVersion: updated.baseVersion,
    moveTo: H.projectId,
    renameTo: 'moved.md',
  });
  expect(moved).toMatchObject({ scope: H.projectId, file: 'moved.md' });
  const movedFile = (name: string, params: Record<string, unknown>) =>
    operate(name, params, H.projectId, 'moved.md');
  const deleted = await movedFile('delete_memory', { baseVersion: moved.baseVersion });
  const listing = (await call(path, 'memories', { scope: H.projectId })) as Listing;
  expect(listing.documents.find((d) => d.file === 'moved.md')).toMatchObject({
    id: deleted.id,
    deleted: true,
    baseVersion: deleted.baseVersion,
  });
  await expect(movedFile('save_memory', { content: 'reuse' })).rejects.toMatchObject({
    status: 409,
  });
  const history = (await call(path, 'memories', {
    scope: H.projectId,
    file: 'moved.md',
    versions: 'list',
  })) as { versions: Document[] };
  const original = history.versions.find((v) => v.content === 'first\nmore')!;
  const restored = await movedFile('update_memory', {
    baseVersion: deleted.baseVersion,
    restoreVersion: original.id,
  });
  expect(restored.content).toBe('first\nmore');
  expect(restored.baseVersion).not.toBe(created.baseVersion);
});

test('section 4 memories lists indexes and first lines, searches, and pages escaped UTF-8 under the tool cap', async () => {
  await relay('save_memory', {
    scope: H.projectId,
    file: 'large.md',
    content: '汉"\n'.repeat(30_000),
  });
  const listing = (await call('Coordinator', 'memories', {}, H.projectId)) as Listing;
  expect(listing.documents.filter((d) => d.file === 'MEMORY.md')).toHaveLength(2);
  const page = (await read('Coordinator', 'large.md', H.projectId)) as Document & {
    nextOffset: number;
  };
  expect(page.nextOffset).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(32 * 1024);
  const next = (await relay('memories', {
    scope: H.projectId,
    file: 'large.md',
    offset: page.nextOffset,
  })) as Document;
  expect(next.content).not.toContain('\ufffd');
  const found = (await relay('memories', { scope: H.projectId, query: 'large' })) as Listing;
  expect(found.documents.map((d) => d.file)).toEqual(['large.md']);
});

test('literal JSON-shaped Markdown is preserved verbatim after index writes', async () => {
  const content =
    '- {"id":"literal","title":"literal","content":"text","fileId":null,"createdAt":1,"updatedAt":1,"lastInjectedAt":null,"history":[],"source":null,"sourceTodoId":null,"sourceBuildId":null}';
  await writeIndex('team', content);
  expect((await read('Coordinator')).content).toBe(content);
});

test.each(['duplicate.md', 'MEMORY.md'])(
  'legacy title collision: %s stays addressable',
  async (title) => {
    const titles = title === 'MEMORY.md' ? [title] : [title, title];
    seed(titles.map((title, i) => ({ id: `legacy-${i}`, title, content: `legacy content ${i}` })));
    ensureMemoryIndex(H.s.db, owner());
    const documents = listStoredMemoryEntries(H.s.db, { teamId: H.teamId, agentId: AGENT_ID });
    expect(new Set(documents.map((d) => d.title)).size).toBe(documents.length);
    for (let i = 0; i < titles.length; i++) {
      const file = documents.find((d) => d.id === `legacy-${i}`)!;
      expect(file.title).not.toBe('MEMORY.md');
      expect(await read('Coordinator', file.title)).toMatchObject({
        id: file.id,
        content: `legacy content ${i}`,
      });
    }
    const snapshot = H.s.db.select().from(agentMemory).all();
    await relay('memories', { scope: 'team' });
    expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
  },
);

test('fold allocates around literal suffixes and rewrites multiline fact references', async () => {
  const rows = [
    { id: 'literal', title: 'topic (2).md', content: 'literal', layer: 'searchable' as const },
    { id: 'file', title: 'topic.md', content: 'existing', layer: 'searchable' as const },
    { id: 'fact', title: 'topic.md', content: 'first\nsecond', layer: 'core' as const },
    { id: 'reserved', title: 'MEMORY.md', content: 'reserved', layer: 'log' as 'searchable' },
    { id: 'incoming', title: 'to\npic.md', content: 'incoming', layer: 'searchable' as const },
    { id: 'destination', title: 'to pic.md', content: 'keep', layer: 'searchable' as const },
  ];
  seed(rows);
  const listing = (await relay('memories', { scope: 'team' })) as Listing;
  expect(listing.documents).toHaveLength(rows.length + 1);
  expect(listing.documents.map((d) => d.file)).toEqual(
    expect.arrayContaining(['MEMORY.md', 'MEMORY (2).md', 'topic (3).md', 'to pic (2).md']),
  );
  expect((await read('Coordinator', 'topic (3).md')).content).toBe('first\nsecond');
  expect((await read('Coordinator')).content).toContain('topic (3).md');
  expect((await read('Coordinator', 'topic (2).md')).content).toBe('literal');
  expect(await read('Coordinator', 'to pic.md')).toMatchObject({
    id: 'destination',
    content: 'keep',
  });
  const snapshot = H.s.db.select().from(agentMemory).all();
  await relay('memories', { scope: 'team' });
  expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
});

test('reserved index mutations and ambiguous edits leave persisted rows unchanged', async () => {
  const index = await read('Coordinator');
  const snapshot = H.s.db.select().from(agentMemory).all();
  for (const [name, params] of [
    ['save_memory', { content: '' }],
    ['delete_memory', { baseVersion: index.baseVersion }],
    [
      'update_memory',
      { baseVersion: index.baseVersion, content: 'two', old_str: 'one', new_str: 'two' },
    ],
  ] as const) {
    await expect(
      relay(name, { scope: 'team', file: 'MEMORY.md', ...params }),
    ).rejects.toMatchObject({ status: 400 });
    expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
  }
});

test('independent document stores stay isolated and workers reject foreign projects', async () => {
  const owner = { teamId: H.teamId, agentId: AGENT_ID, projectId: null, teamScoped: false };
  executeMemoryDocumentTool(H.s.db, owner, 'save_memory', {
    scope: 'team',
    file: 'private.md',
    content: 'private',
  });
  await relay('save_memory', { scope: 'team', file: 'private.md', content: 'team' });
  expect((await read('worker', 'private.md')).content).toBe('team');
  expect(
    executeMemoryDocumentTool(H.s.db, owner, 'memories', { scope: 'team', file: 'private.md' }),
  ).toMatchObject({ content: 'private' });
  await expect(call('worker', 'memories', { scope: 'foreign' })).rejects.toMatchObject({
    status: 404,
  });
});

test('late legacy multiline facts keep distinct files beside an existing Markdown index', async () => {
  await writeIndex('team', '- existing text');
  seed(
    [1, 2].map((n) => ({
      id: `late-${n}`,
      title: 'late.md',
      content: `detail ${n}\nsecond`,
      layer: 'core' as const,
    })),
  );
  const listing = (await relay('memories', { scope: 'team' })) as Listing;
  expect(listing.documents.filter((d) => d.file !== 'MEMORY.md')).toHaveLength(2);
  for (const file of listing.documents.filter((d) => d.file !== 'MEMORY.md')) {
    expect((await read('Coordinator', file.file)).content).toMatch(/^detail [12]\nsecond$/);
    expect((await read('Coordinator')).content).toContain(`记忆文件：${file.file}`);
  }
});

test.each(
  ['x'.repeat(1024), 'x'.repeat(1025), 'line\nbreak', 'carriage\rreturn', 'nul\0byte', ''].flatMap(
    (title) => ['searchable', 'log', 'core'].map((layer) => ({ title, layer })),
  ),
)('legacy invalid file name $title in $layer becomes reachable', async ({ title, layer }) => {
  seed(
    [title, title].map((title, i) => ({
      id: `invalid-${i}`,
      title,
      content: `content ${i}\ndetail`,
      layer: layer as 'searchable',
    })),
  );
  const listing = (await relay('memories', { scope: 'team' })) as Listing;
  const files = listing.documents.filter((d) => d.file !== 'MEMORY.md');
  expect(files).toHaveLength(2);
  for (const file of files) {
    const document = await read('Coordinator', file.file);
    expect(document.content).toMatch(/^content [01]\ndetail$/);
    const updated = (await relay('update_memory', {
      scope: 'team',
      file: file.file,
      content: 'updated',
      baseVersion: document.baseVersion,
    })) as Document;
    await relay('delete_memory', {
      scope: 'team',
      file: file.file,
      baseVersion: updated.baseVersion,
    });
  }
  const snapshot = H.s.db.select().from(agentMemory).all();
  await relay('memories', { scope: 'team' });
  expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
});

test.each([false, true])(
  'project deletion removes project-scoped legacy agent_memory atomically without mutating team memory: fail=%s',
  async (fail) => {
    for (const scope of ['team', H.projectId]) {
      await relay('save_memory', { scope, file: 'lesson.md', content: scope });
      await writeIndex(scope, `- [${scope}](lesson.md)`);
    }
    const snapshot = H.s.db.select().from(agentMemory).all();
    if (fail) {
      H.s.db.run(
        sql`CREATE TRIGGER reject_memory_delete BEFORE DELETE ON agent_memory BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
      );
      expect(() => deleteProject({ db: H.s.db, reposDir: H.s.reposDir }, H.projectId)).toThrow(
        'injected failure',
      );
      expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
      return;
    }
    expect(deleteProject({ db: H.s.db, reposDir: H.s.reposDir }, H.projectId)).toBe(true);
    expect((await read('Coordinator', 'lesson.md')).content).toBe('team');
    const index = await read('Coordinator');
    expect(index.content).toContain('- [team](lesson.md)');
    expect(index.content).not.toContain(H.projectId);
    expect(
      H.s.db
        .select()
        .from(agentMemory)
        .all()
        .filter((row) => row.projectId === H.projectId),
    ).toHaveLength(0);
  },
);

test.each(
  ['MEMORY.md', 'line\r\nbreak.md'].flatMap((title) =>
    ['searchable', 'log', 'core'].map((layer) => ({ title, layer })),
  ),
)('existing Markdown references follow $layer allocation of $title', async ({ title, layer }) => {
  await writeIndex('team', `- [legacy](${encodeURIComponent(title)})（记忆文件：${title}）`);
  seed([
    { id: 'referenced-legacy', title, content: 'legacy\ndetail', layer: layer as 'searchable' },
  ]);
  const listing = (await relay('memories', { scope: 'team' })) as Listing;
  const file = listing.documents.find((d) => d.file !== 'MEMORY.md')!;
  expect((await read('Coordinator')).content).toContain(
    `- [legacy](${encodeURIComponent(file.file)})（记忆文件：${file.file}）`,
  );
  expect((await read('Coordinator', file.file)).content).toBe('legacy\ndetail');
  const snapshot = H.s.db.select().from(agentMemory).all();
  await read('Coordinator');
  expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
});

test.each(['rename', 'move', 'restore'])(
  'document %s rewrites references atomically',
  async (operation) => {
    const created = (await relay('save_memory', {
      scope: 'team',
      file: 'before.md',
      content: 'detail',
    })) as Document;
    await writeIndex('team', '- [file](before.md)（记忆文件：before.md）');
    const base =
      operation === 'restore'
        ? ((await relay('delete_memory', {
            scope: 'team',
            file: 'before.md',
            baseVersion: created.baseVersion,
          })) as Document)
        : created;
    const updated = (await relay('update_memory', {
      scope: 'team',
      file: 'before.md',
      baseVersion: base.baseVersion,
      renameTo: 'after.md',
      ...(operation === 'move' ? { moveTo: H.projectId } : {}),
      ...(operation === 'restore' ? { restoreVersion: created.id } : {}),
    })) as Document;
    expect((await read('Coordinator')).content).toBe('- [file](after.md)（记忆文件：after.md）');
    expect((await read('Coordinator', updated.file, updated.scope)).content).toBe('detail');
  },
);

test('reference rewrite failure rolls back startup allocation', async () => {
  await writeIndex('team', '- [legacy](MEMORY.md)');
  seed([{ id: 'rollback-file', title: 'MEMORY.md', content: 'detail' }]);
  const snapshot = H.s.db.select().from(agentMemory).all();
  H.s.db.run(sql`CREATE TRIGGER reject_reference BEFORE UPDATE OF content ON agent_memory
    WHEN NEW.content != OLD.content BEGIN SELECT RAISE(ABORT, 'reference failure'); END`);
  await expect(read('Coordinator')).rejects.toThrow('reference failure');
  expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
});

test.each(['rename', 'move', 'restore'])(
  'reference failure rolls back document %s',
  async (operation) => {
    const created = (await relay('save_memory', {
      scope: 'team',
      file: 'before.md',
      content: 'detail',
    })) as Document;
    await writeIndex('team', '- [file](before.md)');
    if (operation === 'move') await read('Coordinator', 'MEMORY.md', H.projectId);
    const base =
      operation === 'restore'
        ? ((await relay('delete_memory', {
            scope: 'team',
            file: 'before.md',
            baseVersion: created.baseVersion,
          })) as Document)
        : created;
    const snapshot = H.s.db.select().from(agentMemory).all();
    H.s.db.run(sql`CREATE TRIGGER reject_reference BEFORE UPDATE OF content ON agent_memory
    WHEN NEW.content != OLD.content BEGIN SELECT RAISE(ABORT, 'reference failure'); END`);
    await expect(
      relay('update_memory', {
        scope: 'team',
        file: 'before.md',
        baseVersion: base.baseVersion,
        renameTo: 'after.md',
        ...(operation === 'move' ? { moveTo: H.projectId } : {}),
        ...(operation === 'restore' ? { restoreVersion: created.id } : {}),
      }),
    ).rejects.toThrow('reference failure');
    expect(H.s.db.select().from(agentMemory).all()).toEqual(snapshot);
  },
);

test('startup reference rewrites preserve independent and project indexes', async () => {
  const content = '- [legacy](MEMORY.md)';
  const independentOwner = { ...owner(), teamScoped: false };
  const index = executeMemoryDocumentTool(H.s.db, independentOwner, 'memories', {
    scope: 'team',
    file: 'MEMORY.md',
  }) as Document;
  executeMemoryDocumentTool(H.s.db, independentOwner, 'update_memory', {
    scope: 'team',
    file: 'MEMORY.md',
    baseVersion: index.baseVersion,
    content,
  });
  await writeIndex(H.projectId, content);
  await writeIndex('team', content);
  seed([{ id: 'shared-legacy', title: 'MEMORY.md', content: 'detail' }]);
  expect((await read('Coordinator')).content).toBe('- [legacy](MEMORY%20(2).md)');
  expect((await read('Coordinator', 'MEMORY.md', H.projectId)).content).toBe(content);
  expect(
    executeMemoryDocumentTool(H.s.db, independentOwner, 'memories', {
      scope: 'team',
      file: 'MEMORY.md',
    }),
  ).toMatchObject({ content });
});

test('team preferences stay under the cap, keep project facts out, and record provenance', async () => {
  const line = (n: number) => `- 偏好${n}：${'字'.repeat(90)}`;
  const full = Array.from({ length: 20 }, (_, i) => line(i)).join('\n');
  await writeIndex('team', full);
  const over = writeIndex('team', `${full}\n${line(99)}`);
  await expect(over).rejects.toMatchObject({ status: 400 });
  await expect(over).rejects.toThrow('先合并或删掉旧条目');
  await expect(
    writeIndex('team', [full, ...Array.from({ length: 4 }, (_, i) => line(50 + i))].join('\n')),
  ).rejects.toThrow('先合并或删掉旧条目');
  const shrunk = full.split('\n').slice(1).join('\n');
  expect(await writeIndex('team', shrunk)).toMatchObject({ content: shrunk });

  await expect(writeIndex('team', `${shrunk}\n- 发版：Demo 的发版走 tag`)).rejects.toThrow(
    `scope 填 ${H.projectId}`,
  );
  expect(await writeIndex('team', `${shrunk}\n- 演示：demonstrate 时先截图`)).toMatchObject({
    scope: 'team',
  });
  const project = await writeIndex(H.projectId, '- 发版：demo 的发版走 tag');
  expect(project).toMatchObject({ scope: H.projectId });

  const { baseVersion } = await read('Coordinator');
  executeMemoryDocumentTool(
    H.s.db,
    { ...owner(), sourceMessageId: 'msg-remember' },
    'update_memory',
    {
      scope: 'team',
      file: 'MEMORY.md',
      baseVersion,
      old_str: line(1),
      new_str: '- 回复语言：回复用中文',
    },
  );
  const entries = H.s.db.select().from(teamMemoryEntry).all();
  expect(entries).toHaveLength(20);
  expect(entries.find((e) => e.line === '- 回复语言：回复用中文')).toMatchObject({
    sourceMessageId: 'msg-remember',
  });
  expect(entries.some((e) => e.line === line(1))).toBe(false);
});

test('save_memory warns with indexBaseVersion when unlinked from MEMORY.md and omits the reminder once linked', async () => {
  const indexBefore = await read('Coordinator');
  const created = (await relay('save_memory', {
    scope: 'team',
    file: 'reply-style.md',
    content: 'Conclusion first.',
  })) as Document;
  expect(created.reminder).toContain('MEMORY.md');
  expect(created.reminder).toContain('not loaded automatically');
  expect(created.indexBaseVersion).toBe(indexBefore.baseVersion);

  await relay('update_memory', {
    scope: 'team',
    file: 'MEMORY.md',
    baseVersion: created.indexBaseVersion,
    content: '- [reply style](reply-style.md)',
  });
  expect((await read('Coordinator')).content).toContain('reply-style.md');

  const currentIndex = await read('Coordinator');
  await relay('update_memory', {
    scope: 'team',
    file: 'MEMORY.md',
    baseVersion: currentIndex.baseVersion,
    content: `${currentIndex.content}\n- [my rule](my%20rule.md)`,
  });
  const linked = (await relay('save_memory', {
    scope: 'team',
    file: 'my rule.md',
    content: 'Encoded link already exists.',
  })) as Document;
  expect(linked.reminder).toBeUndefined();
  expect(linked.indexBaseVersion).toBeUndefined();
});
