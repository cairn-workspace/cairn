import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { injectMemoryDocuments } from '../src/services/memory.js';
import {
  appendMemoryIndex,
  executeMemoryDocumentTool,
  rememberMemoryFile,
} from '../src/services/memory-documents.js';
import {
  AGENT_ID,
  executeWorkerMemoryTool,
  H,
  memoryRelay,
  registerChiefHarness,
} from './chief-harness.js';

registerChiefHarness();

type Document = { file: string; scope: string; baseVersion: string; content: string; id: string };
function worker(name: string, params: Record<string, unknown>) {
  return executeWorkerMemoryTool(
    H.s.db,
    {
      teamId: H.teamId,
      agentId: AGENT_ID,
      sourceName: 'worker',
      todoId: 'task',
      projectId: H.projectId,
      buildId: 'build',
      attachmentsDir: H.s.attachmentsDir,
    },
    name,
    params,
  ).then((text) => JSON.parse(text));
}
const paths = ['Coordinator', 'worker'] as const;
function call(path: (typeof paths)[number], name: string, params: Record<string, unknown>) {
  return path === 'Coordinator' ? memoryRelay(name, params) : worker(name, params);
}
async function read(path: (typeof paths)[number], file = 'MEMORY.md', scope = 'team') {
  return (await call(path, 'memories', { scope, file })) as Document;
}

test.each(paths)('section 4 %s document mutations', async (path) => {
  const lesson = (name: string, params: Record<string, unknown>) =>
    call(path, name, { scope: 'team', file: 'lesson.md', ...params });
  const index = await read(path);
  expect(index).toMatchObject({ file: 'MEMORY.md', content: '' });
  const created = (await lesson('save_memory', {
    content: 'first\nmore',
  })) as Document;
  const updated = (await lesson('update_memory', {
    baseVersion: created.baseVersion,
    old_str: 'first',
    new_str: 'second',
  })) as Document;
  expect(updated.content).toBe('second\nmore');
  await expect(
    lesson('delete_memory', {
      baseVersion: created.baseVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    lesson('update_memory', {
      baseVersion: updated.baseVersion,
      old_str: 'absent',
      new_str: '',
    }),
  ).rejects.toThrow('not found verbatim');
  await call(path, 'save_memory', {
    scope: H.projectId,
    file: 'taken.md',
    content: 'keep destination',
  });
  for (const change of [{ renameTo: 'MEMORY.md' }, { moveTo: H.projectId, renameTo: 'taken.md' }]) {
    await expect(
      lesson('update_memory', {
        baseVersion: updated.baseVersion,
        ...change,
      }),
    ).rejects.toMatchObject({ status: change.renameTo === 'MEMORY.md' ? 400 : 409 });
    expect((await read(path, 'lesson.md')).baseVersion).toBe(updated.baseVersion);
  }
  await expect(
    lesson('update_memory', {
      baseVersion: updated.baseVersion,
      old_str: 'o',
      new_str: '',
    }),
  ).rejects.toThrow('multiple occurrences');
  const moved = (await lesson('update_memory', {
    baseVersion: updated.baseVersion,
    moveTo: H.projectId,
    renameTo: 'moved.md',
  })) as Document;
  expect(moved).toMatchObject({ scope: H.projectId, file: 'moved.md' });
  const deleted = (await call(path, 'delete_memory', {
    scope: H.projectId,
    file: 'moved.md',
    baseVersion: moved.baseVersion,
  })) as Document;
  await expect(
    call(path, 'save_memory', { scope: H.projectId, file: 'moved.md', content: 'reuse' }),
  ).rejects.toMatchObject({ status: 409 });
  const versions = (await call(path, 'memories', {
    scope: H.projectId,
    file: 'moved.md',
    versions: 'list',
  })) as { versions: { id: string; content: string }[] };
  const original = versions.versions.find((v) => v.content === 'first\nmore')!;
  expect(original).toBeTruthy();
  const restored = (await call(path, 'update_memory', {
    scope: H.projectId,
    file: 'moved.md',
    baseVersion: deleted.baseVersion,
    restoreVersion: original.id,
  })) as Document;
  expect(restored.content).toBe('first\nmore');
  expect(restored.baseVersion).not.toBe(created.baseVersion);
});

test.each(paths)(
  'a retried %s memory mutation reports the write that already happened',
  async (path) => {
    const file = `retry-${path}.md`;
    const created = (await call(path, 'save_memory', {
      scope: 'team',
      file,
      content: 'alpha',
    })) as Document;
    const savedAgain = (await call(path, 'save_memory', {
      scope: 'team',
      file,
      content: 'alpha',
    })) as Document;
    expect(savedAgain.id).toBe(created.id);
    expect(savedAgain.baseVersion).toBe(created.baseVersion);

    const updated = (await call(path, 'update_memory', {
      scope: 'team',
      file,
      baseVersion: created.baseVersion,
      content: 'beta',
    })) as Document;
    const updatedAgain = (await call(path, 'update_memory', {
      scope: 'team',
      file,
      baseVersion: created.baseVersion,
      content: 'beta',
    })) as Document;
    expect(updatedAgain.id).toBe(updated.id);
    expect(updatedAgain.content).toBe('beta');

    const edited = (await call(path, 'update_memory', {
      scope: 'team',
      file,
      baseVersion: updated.baseVersion,
      old_str: 'beta',
      new_str: 'gamma',
    })) as Document;
    const editedAgain = (await call(path, 'update_memory', {
      scope: 'team',
      file,
      baseVersion: updated.baseVersion,
      old_str: 'beta',
      new_str: 'gamma',
    })) as Document;
    expect(editedAgain.id).toBe(edited.id);
    expect(editedAgain.content).toBe('gamma');

    const deleted = (await call(path, 'delete_memory', {
      scope: 'team',
      file,
      baseVersion: edited.baseVersion,
    })) as Document & { deleted: boolean };
    expect(deleted.deleted).toBe(true);
    const deletedAgain = (await call(path, 'delete_memory', {
      scope: 'team',
      file,
      baseVersion: edited.baseVersion,
    })) as Document & { deleted: boolean };
    expect(deletedAgain.deleted).toBe(true);

    await expect(
      call(path, 'save_memory', { scope: 'team', file, content: 'other' }),
    ).rejects.toMatchObject({
      status: 409,
    });
  },
);

test.each(paths)('an append-style edit replays from its receipt (%s)', async (path) => {
  const file = `append-${path}.md`;
  const created = (await call(path, 'save_memory', {
    scope: 'team',
    file,
    content: 'alpha',
  })) as Document;
  const appended = (await call(path, 'update_memory', {
    scope: 'team',
    file,
    baseVersion: created.baseVersion,
    old_str: 'alpha',
    new_str: 'alpha plus',
  })) as Document;
  expect(appended.content).toBe('alpha plus');
  const replayed = (await call(path, 'update_memory', {
    scope: 'team',
    file,
    baseVersion: created.baseVersion,
    old_str: 'alpha',
    new_str: 'alpha plus',
  })) as Document;
  expect(replayed.id).toBe(appended.id);
  expect(replayed.content).toBe('alpha plus');
});

test.each(paths)(
  'a stale edit whose text another writer changed is not reported as saved (%s)',
  async (path) => {
    const file = `changed-${path}.md`;
    const created = (await call(path, 'save_memory', {
      scope: 'team',
      file,
      content: 'alpha beta',
    })) as Document;
    await call(path, 'update_memory', {
      scope: 'team',
      file,
      baseVersion: created.baseVersion,
      content: 'alpha gamma',
    });
    await expect(
      call(path, 'update_memory', {
        scope: 'team',
        file,
        baseVersion: created.baseVersion,
        old_str: 'beta',
        new_str: 'gamma',
      }),
    ).rejects.toThrow();
    const after = (await call(path, 'memories', { scope: 'team', file })) as Document;
    expect(after.content).toBe('alpha gamma');
  },
);

test('section 4 memories lists indexes and first lines, searches, and pages escaped UTF-8 under the tool cap', async () => {
  await memoryRelay('save_memory', {
    scope: H.projectId,
    file: 'large.md',
    content: '汉"\n'.repeat(30_000),
  });
  const listing = (await memoryRelay('memories', {}, { turnScopeProjectId: H.projectId })) as {
    documents: Document[];
  };
  expect(listing.documents.filter((d) => d.file === 'MEMORY.md')).toHaveLength(2);
  const page = (await read('Coordinator', 'large.md', H.projectId)) as Document & {
    nextOffset: number;
  };
  expect(page.nextOffset).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(32 * 1024);
  const next = (await memoryRelay('memories', {
    scope: H.projectId,
    file: 'large.md',
    offset: page.nextOffset,
  })) as Document;
  expect(next.content).not.toContain('\ufffd');
  const found = (await memoryRelay('memories', { scope: H.projectId, query: 'large' })) as {
    documents: Document[];
  };
  expect(found.documents.map((d) => d.file)).toEqual(['large.md']);
});

test('an over-bound index write succeeds with a normal-turn tidy reminder', async () => {
  const index = await read('Coordinator');
  const result = (await memoryRelay('update_memory', {
    scope: 'team',
    file: 'MEMORY.md',
    content: 'line\n'.repeat(205),
    baseVersion: index.baseVersion,
  })) as Document & { reminder: string };
  expect(result.reminder).toContain('memories');
  expect(result.reminder).toContain('normal turn');
  expect(result.reminder).toContain('update_memory');
  expect(result.reminder).toContain('delete_memory');
  expect((await read('Coordinator')).content).toBe('line\n'.repeat(205));
});

test.each(paths)('injected baseVersion updates the index through %s', async (path) => {
  const injected = injectMemoryDocuments(H.s.db, {
    teamId: H.teamId,
    agentId: AGENT_ID,
    projectId: null,
  }).memories.find((row) => row.title === 'MEMORY.md')!;
  const updated = (await call(path, 'update_memory', {
    scope: 'team',
    file: 'MEMORY.md',
    baseVersion: injected.baseVersion,
    content: '- updated',
  })) as Document;
  expect(updated.content).toBe('- updated');
  expect((await read(path)).baseVersion).toBe(updated.baseVersion);
});
test('injected revision is accepted by the document API', () => {
  const owner = { teamId: H.teamId, agentId: AGENT_ID, projectId: null };
  const injected = injectMemoryDocuments(H.s.db, owner).memories[0]!;
  expect(
    executeMemoryDocumentTool(H.s.db, owner, 'update_memory', {
      scope: 'team',
      file: 'MEMORY.md',
      baseVersion: injected.baseVersion,
      content: '- direct',
    }),
  ).toMatchObject({ content: '- direct' });
});
test.each(['MEMORY.md', 'duplicate.md', 'bad\nname\0.md', 'x'.repeat(1200), 'cut \uD83D'])(
  'internal callers allocate reachable files for %s',
  (title) => {
    const owner = { teamId: H.teamId, agentId: AGENT_ID, projectId: H.projectId };
    const first = rememberMemoryFile(H.s.db, owner, title, 'first file');
    expect(appendMemoryIndex(H.s.db, owner, title, 'second\nfile')).toBe(true);
    expect(appendMemoryIndex(H.s.db, owner, title, 'second\nfile')).toBe(false);
    const { documents } = executeMemoryDocumentTool(H.s.db, owner, 'memories', {
      scope: H.projectId,
    }) as { documents: Document[] };
    expect(new Set(documents.map((row) => row.file)).size).toBe(documents.length);
    expect(documents.some((row) => row.id === first.id)).toBe(true);
    for (const row of documents.filter((row) => row.file !== 'MEMORY.md')) {
      expect(
        executeMemoryDocumentTool(H.s.db, owner, 'memories', {
          scope: H.projectId,
          file: row.file,
        }),
      ).toMatchObject({ id: row.id });
    }
  },
);

test('curation returns a file id that survives document reads and injection folds', async () => {
  const { id } = rememberMemoryFile(
    H.s.db,
    { teamId: H.teamId, agentId: AGENT_ID, projectId: H.projectId, sourceBuildId: 'two' },
    'curated'.repeat(300),
    'durable curated lesson',
  );
  await memoryRelay('memories', { scope: H.projectId });
  const rows = H.s.db.select().from(agentMemory).all();
  const row = rows.find((r) => r.id === id)!;
  expect(row.title.length).toBeLessThanOrEqual(1024);
  expect(row.layer).toBe('searchable');
  expect(row.invalidAt).toBeNull();
  expect(row.content).toBe('durable curated lesson');
});

test.each(['append', 'remember'] as const)(
  'spilled references stay injected for %s at either load bound',
  async (path) => {
    const owner = { teamId: H.teamId, agentId: AGENT_ID, projectId: H.projectId };
    for (const content of [Array(200).fill('existing').join('\n'), 'x'.repeat(25 * 1024)]) {
      const index = await read('Coordinator', 'MEMORY.md', H.projectId);
      await memoryRelay('update_memory', {
        scope: H.projectId,
        file: 'MEMORY.md',
        baseVersion: index.baseVersion,
        content,
      });
      const title = `new-${content.length}.md`;
      if (path === 'append') appendMemoryIndex(H.s.db, owner, title, `detail-${content.length}`);
      else rememberMemoryFile(H.s.db, owner, title, `detail-${content.length}`);
      const injected = injectMemoryDocuments(H.s.db, { ...owner, projectOnly: true }).memories[0]!;
      expect(injected.content).toContain(`](${title})`);
      const current = await read('Coordinator', 'MEMORY.md', H.projectId);
      const stored = H.s.db
        .select()
        .from(agentMemory)
        .all()
        .find((row) => row.id === current.id)!;
      expect(stored.content).toContain(content);
      expect(await read('Coordinator', title, H.projectId)).toMatchObject({
        content: `detail-${content.length}`,
      });
    }
  },
);

test.each(['same fact', 'same\nmultiline fact'])(
  'flush idempotence ignores generated titles for %s',
  (detail) => {
    const owner = { teamId: H.teamId, agentId: AGENT_ID, projectId: null };
    expect(appendMemoryIndex(H.s.db, owner, 'first：title', detail)).toBe(true);
    const before = H.s.db.select().from(agentMemory).all();
    expect(appendMemoryIndex(H.s.db, owner, 'another generated title', detail)).toBe(false);
    expect(H.s.db.select().from(agentMemory).all()).toEqual(before);
  },
);
