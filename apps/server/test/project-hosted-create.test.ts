import { readdirSync } from 'node:fs';
import { projectRecordSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

describe('hosted project creation refusal', () => {
  test.each([{ field: 'kind' }, { field: 'repoKind' }] as const)(
    'POST /api/projects with $field hosted returns 400 and provisions nothing',
    async ({ field }) => {
      const s = bootServer();
      const res = await req(s.app, 'POST', '/api/projects', { name: 'x', [field]: 'hosted' });
      const text = await res.text();
      expect(res.status, text).toBe(400);
      expect(readdirSync(s.reposDir)).toEqual([]);
      expect(s.db.select().from(projectTable).all()).toEqual([]);
    },
  );

  test('a legacy hosted row remains readable in GET /api/projects', async () => {
    const s = bootServer();
    s.db
      .insert(projectTable)
      .values({
        id: 'legacy-hosted',
        name: 'Legacy Hosted',
        teamId: s.team.id,
        repoKind: 'hosted',
        repoName: 'legacy-hosted',
      })
      .run();

    const res = await req(s.app, 'GET', `/api/projects?teamId=${s.team.id}`);
    expect(res.status).toBe(200);
    const rows = projectRecordSchema.array().parse(await res.json());
    expect(rows).toContainEqual(
      expect.objectContaining({
        id: 'legacy-hosted',
        repoKind: 'hosted',
        repoName: 'legacy-hosted',
      }),
    );
  });
});
