import { afterEach, describe, expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { ensureMemoryIndex } from '../src/services/memory.js';
import { readMemoryDocument } from '../src/services/memory-files.js';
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

describe('routes-memories PATCH rename normalization', () => {
  test('appends .md when renaming without suffix and keeps same-name normalization idempotent', async () => {
    const s = boot();
    const scope = { teamId: s.team.id, projectId: null };
    const id = seedDocument(s, 'old-name.md', 'body');

    const contentOnly = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${id}`, {
      content: 'body v2',
    });
    expect(contentOnly.status).toBe(200);
    const afterContent = (await contentOnly.json()) as {
      id: string;
      title: string;
      content: string;
    };
    expect(afterContent.title).toBe('old-name.md');
    expect(afterContent.content).toBe('body v2');

    const renamedRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${afterContent.id}`,
      { title: '  new-name  ' },
    );
    expect(renamedRes.status).toBe(200);
    const renamed = (await renamedRes.json()) as { id: string; title: string; content: string };
    expect(renamed.title).toBe('new-name.md');
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/old-name.md')).toBeNull();
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/new-name.md')?.content).toBe('body v2');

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
      { title: 'memory/prefixed-name' },
    );
    expect(prefixedRes.status).toBe(200);
    const prefixed = (await prefixedRes.json()) as { id: string; title: string };
    expect(prefixed.title).toBe('prefixed-name.md');
    expect(readMemoryDocument(s.ctx.dataDir, scope, 'memory/prefixed-name.md')?.content).toBe(
      'updated body',
    );

    seedDocument(s, 'taken.md', 'existing');
    const conflictRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${prefixed.id}`,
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
});
