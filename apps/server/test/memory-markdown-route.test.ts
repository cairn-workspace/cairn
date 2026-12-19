import { afterEach, describe, expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { readMemoryDocument } from '../src/services/memory/memory-files.js';
import { migrateRowMemoryToFiles } from '../src/services/memory/memory-migrate-files.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.dispose();
});

function boot() {
  const server = bootServer();
  servers.push(server);
  return server;
}

describe('memory route compatibility over Markdown files', () => {
  test('GET projects migrated Markdown files, PATCH edits them, and DELETE removes them', async () => {
    const s = boot();
    s.db
      .insert(agentMemory)
      .values({
        id: 'legacy-topic-row',
        agentId: s.team.id,
        teamId: s.team.id,
        title: 'deploy.md',
        content: 'ship carefully',
        layer: 'searchable',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    migrateRowMemoryToFiles({ db: s.db, dataDir: s.ctx.dataDir }, { teamId: s.team.id });

    const listResponse = await req(s.app, 'GET', `/api/teams/${s.team.id}/memories`);
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as Array<{
      id: string;
      title: string;
      content: string;
    }>;
    const projected = list.find((memory) => memory.title === 'deploy.md');
    expect(projected?.content).toBe('ship carefully');
    expect(list.some((memory) => memory.id === 'legacy-topic-row')).toBe(false);
    expect(projected?.id.startsWith('mem_')).toBe(true);
    if (projected === undefined) throw new Error('projected memory missing');

    const patch = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/memories/${encodeURIComponent(projected.id)}`,
      { content: 'ship very carefully' },
    );
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as { id: string; content: string };
    expect(patched.id).toBe(projected.id);
    expect(patched.content).toBe('ship very carefully');
    expect(
      readMemoryDocument(s.ctx.dataDir, { teamId: s.team.id, projectId: null }, 'memory/deploy.md')
        ?.content,
    ).toBe('ship very carefully');

    const removed = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/memories/${encodeURIComponent(projected.id)}`,
    );
    expect(removed.status).toBe(204);
    expect(
      readMemoryDocument(s.ctx.dataDir, { teamId: s.team.id, projectId: null }, 'memory/deploy.md'),
    ).toBeNull();
  });
});
