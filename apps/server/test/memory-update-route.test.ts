import { afterEach, describe, expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { ensureMemoryIndex } from '../src/services/memory.js';
import { readMemoryDocument } from '../src/services/memory-files.js';
import { migrateRowMemoryToFiles } from '../src/services/memory-migrate-files.js';
import { defaultAppendSystemPromptLoader } from '../src/services/oar-coordinator-supervisor.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

function seedDocument(s: TestServer, title: string, content: string) {
  s.db
    .insert(agentMemory)
    .values({
      id: `doc-${title}`,
      agentId: s.team.id,
      teamId: s.team.id,
      title,
      content,
      layer: 'searchable',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return `doc-${title}`;
}

type Listed = { id: string; title: string; content: string; layer: string };

async function list(s: TestServer): Promise<Listed[]> {
  return (await (await req(s.app, 'GET', `/api/teams/${s.team.id}/memories`)).json()) as Listed[];
}

describe('PATCH /api/teams/{id}/memories/{mid}', () => {
  test('editing an unmigrated row writes the Markdown file the Coordinator reads', async () => {
    const s = boot();
    const id = seedDocument(s, 'deploy-notes.md', 'ship friday');
    const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {
      content: 'ship monday',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { id: string; content: string };
    expect(updated.id.startsWith('mem_')).toBe(true);
    expect(updated.content).toBe('ship monday');
    const scope = { teamId: s.team.id, projectId: null };
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/deploy-notes.md')?.content).toBe(
      'ship monday',
    );
    const rows = await list(s);
    expect(rows.filter((m) => m.title === 'deploy-notes.md')).toHaveLength(1);
    expect(rows.find((m) => m.id === updated.id)?.content).toBe('ship monday');
    const prompt = defaultAppendSystemPromptLoader(
      s.db,
      s.ctx.dataDir,
    )({
      teamId: s.team.id,
      threadId: 'thread-1',
      projectId: null,
    });
    expect(prompt).not.toContain('ship friday');
  });

  test('the Coordinator prompt carries an owner edit of the MEMORY.md row', async () => {
    const s = boot();
    const index = ensureMemoryIndex(s.db, {
      agentId: s.team.id,
      teamId: s.team.id,
      projectId: null,
    });
    await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${index.id}`, {
      content: 'always run pnpm test',
    });
    const prompt = defaultAppendSystemPromptLoader(
      s.db,
      s.ctx.dataDir,
    )({
      teamId: s.team.id,
      threadId: 'thread-1',
      projectId: null,
    });
    expect(prompt).toContain('always run pnpm test');
  });

  test('a later boot migration keeps the owner edit, the delete and the rename', async () => {
    const s = boot();
    const edited = seedDocument(s, 'edited.md', 'ship friday');
    const removed = seedDocument(s, 'removed.md', 'old');
    const renamed = seedDocument(s, 'before.md', 'same');
    const url = (id: string) => `/api/teams/${s.team.id}/memories/${id}`;
    await req(s.app, 'PATCH', url(edited), { content: 'ship monday' });
    expect((await req(s.app, 'DELETE', url(removed))).status).toBe(204);
    await req(s.app, 'PATCH', url(renamed), { title: 'after.md' });
    migrateRowMemoryToFiles({ db: s.db, dataDir: s.ctx.dataDir }, { teamId: s.team.id });
    const scope = { teamId: s.team.id, projectId: null };
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/edited.md')?.content).toBe(
      'ship monday',
    );
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/removed.md')).toBeNull();
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/before.md')).toBeNull();
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/after.md')?.content).toBe('same');
  });

  test('every live core row survives migration and stays editable', async () => {
    const s = boot();
    for (const [id, content, updatedAt] of [
      ['fact-1', 'fact one', 1],
      ['fact-2', 'fact two', 2],
    ] as const)
      s.db
        .insert(agentMemory)
        .values({
          id,
          agentId: s.team.id,
          teamId: s.team.id,
          title: id,
          content,
          layer: 'core',
          createdAt: 1,
          updatedAt,
        })
        .run();
    const rows = await list(s);
    expect(rows.map((m) => m.content).sort()).toEqual(['fact one', 'fact two']);
    const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/fact-1`, {
      content: 'fact one, fixed',
    });
    expect(res.status).toBe(200);
    expect((await list(s)).map((m) => m.content).sort()).toEqual(['fact one, fixed', 'fact two']);
  });

  test("an agent's own MEMORY.md row id never edits or deletes the team MEMORY.md", async () => {
    const s = boot();
    const index = ensureMemoryIndex(s.db, {
      agentId: s.team.id,
      teamId: s.team.id,
      projectId: null,
    });
    await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${index.id}`, {
      content: 'team rule',
    });
    s.db
      .insert(agentMemory)
      .values({
        id: 'verifier-row',
        agentId: 'verifier',
        teamId: s.team.id,
        title: 'MEMORY.md',
        content: 'verifier note',
        layer: 'core',
        independent: true,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const url = `/api/teams/${s.team.id}/memories/verifier-row`;
    expect((await req(s.app, 'PATCH', url, { content: 'hijack' })).status).toBe(404);
    expect((await req(s.app, 'DELETE', url)).status).toBe(404);
    const scope = { teamId: s.team.id, projectId: null };
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'MEMORY.md')?.content).toBe('team rule');
  });

  test('DELETE removes the Markdown file; a second delete is 404', async () => {
    const s = boot();
    const id = seedDocument(s, 'gone.md', 'bye');
    const url = `/api/teams/${s.team.id}/memories/${id}`;
    expect((await req(s.app, 'DELETE', url)).status).toBe(204);
    expect((await list(s)).some((m) => m.title === 'gone.md')).toBe(false);
    expect((await req(s.app, 'DELETE', url)).status).toBe(404);
  });

  test('editing the MEMORY.md index row lands in MEMORY.md', async () => {
    const s = boot();
    const index = ensureMemoryIndex(s.db, {
      agentId: s.team.id,
      teamId: s.team.id,
      projectId: null,
    });
    const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${index.id}`, {
      content: 'always run pnpm test',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { layer: string; content: string };
    expect(updated.layer).toBe('core');
    const scope = { teamId: s.team.id, projectId: null };
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'MEMORY.md')?.content).toBe(
      'always run pnpm test',
    );
  });

  test('after boot migration GET returns the row once with a Markdown id', async () => {
    const s = boot();
    const id = seedDocument(s, 'once.md', 'body');
    migrateRowMemoryToFiles({ db: s.db, dataDir: s.ctx.dataDir }, { teamId: s.team.id });
    const rows = await list(s);
    expect(rows.filter((m) => m.title === 'once.md')).toHaveLength(1);
    expect(rows.some((m) => m.id === id)).toBe(false);
    expect(rows.find((m) => m.title === 'once.md')?.id.startsWith('mem_')).toBe(true);
  });

  test('renames a document file', async () => {
    const s = boot();
    const id = seedDocument(s, 'old-name.md', 'body');
    const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {
      title: 'new-name.md',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { title: string }).title).toBe('new-name.md');
  });

  test('appends .md when renaming without suffix and keeps same-name normalization idempotent', async () => {
    const s = boot();
    const scope = { teamId: s.team.id, projectId: null };
    const id = seedDocument(s, 'old-name.md', 'body');
    const renamedRes = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {
      title: '  new-name  ',
    });
    expect(renamedRes.status).toBe(200);
    const renamed = (await renamedRes.json()) as { id: string; title: string; content: string };
    expect(renamed.title).toBe('new-name.md');
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/old-name.md')).toBeNull();
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/new-name.md')?.content).toBe('body');

    const sameNameRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${renamed.id}`,
      {
        title: 'new-name',
        content: 'updated body',
      },
    );
    expect(sameNameRes.status).toBe(200);
    const sameName = (await sameNameRes.json()) as { id: string; title: string; content: string };
    expect(sameName.title).toBe('new-name.md');
    expect(sameName.content).toBe('updated body');
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/new-name.md')?.content).toBe(
      'updated body',
    );

    const prefixedRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${sameName.id}`,
      {
        title: 'memory/prefixed-name',
      },
    );
    expect(prefixedRes.status).toBe(200);
    expect(((await prefixedRes.json()) as { title: string }).title).toBe('prefixed-name.md');
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/prefixed-name.md')?.content).toBe(
      'updated body',
    );

    seedDocument(s, 'taken.md', 'existing');
    const currentRows = await list(s);
    const prefixed = currentRows.find((m) => m.title === 'prefixed-name.md');
    expect(prefixed).toBeDefined();
    const conflictRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${prefixed?.id}`,
      {
        title: 'taken',
        content: 'should not overwrite',
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/prefixed-name.md')?.content).toBe(
      'updated body',
    );
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/taken.md')?.content).toBe('existing');
  });

  test('rejects illegal rename paths including .. and reserved names without mutating content', async () => {
    const s = boot();
    const scope = { teamId: s.team.id, projectId: null };
    const id = seedDocument(s, 'notes.md', 'original');
    for (const title of [
      '..',
      '../escape',
      '../escape.md',
      'memory/../escape',
      'memory/../escape.md',
      '..\\escape',
      '.hidden',
      '.md',
      '   ',
      'sub/nested',
      'journal/2026-01.md',
      '_removed.md',
      'MEMORY.md',
      'MEMORY',
      'memory/MEMORY.md',
    ]) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {
        title,
        content: 'should not persist',
      });
      expect(res.status, `expected 400 for title=${JSON.stringify(title)}`).toBe(400);
      expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/notes.md')?.content).toBe('original');
    }
  });

  test('rejects renaming the root MEMORY.md index with or without .md suffix', async () => {
    const s = boot();
    const scope = { teamId: s.team.id, projectId: null };
    const index = ensureMemoryIndex(s.db, {
      agentId: s.team.id,
      teamId: s.team.id,
      projectId: null,
    });
    const init = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${index.id}`, {
      content: 'index body',
    });
    expect(init.status).toBe(200);
    const updatedIndex = (await init.json()) as { id: string };

    for (const title of ['other', 'other.md', 'MEMORY', '../escape']) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${updatedIndex.id}`, {
        title,
        content: 'should not persist',
      });
      expect(res.status, `expected 400 for index rename title=${JSON.stringify(title)}`).toBe(400);
      expect(readMemoryDocument(s.ctx.dataDir, scope, 'MEMORY.md')?.content).toBe('index body');
    }
  });

  test('unknown memory and empty body reject', async () => {
    const s = boot();
    expect(
      (await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/nope`, { content: 'x' })).status,
    ).toBe(404);
    const id = seedDocument(s, 'a.md', 'x');
    expect((await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {})).status).toBe(
      400,
    );
    expect(
      (await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, { surprise: 1 })).status,
    ).toBe(400);
  });
});
