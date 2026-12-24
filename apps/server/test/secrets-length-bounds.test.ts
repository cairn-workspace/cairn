import { secretRequestAnswerSchema, secretRequestParamsSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { secret as secretTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

describe('secret name and description max-length bounds (#5736)', () => {
  test('POST /api/teams/:id/secrets rejects oversized name and description with 400', async () => {
    const s = bootServer();
    try {
      const path = `/api/teams/${s.team.id}/secrets`;

      const longNameRes = await req(s.app, 'POST', path, {
        name: 'A'.repeat(5000),
        description: 'ok',
        value: 'sk-test-value-1',
      });
      expect(longNameRes.status).toBe(400);

      const longDescRes = await req(s.app, 'POST', path, {
        name: 'VALID_SECRET_NAME',
        description: 'D'.repeat(5000),
        value: 'sk-test-value-2',
      });
      expect(longDescRes.status).toBe(400);

      const overOneName = await req(s.app, 'POST', path, {
        name: 'A'.repeat(129),
        value: 'sk-test-value-3',
      });
      expect(overOneName.status).toBe(400);

      const overOneDesc = await req(s.app, 'POST', path, {
        name: 'VALID_SECRET_NAME_2',
        description: 'D'.repeat(501),
        value: 'sk-test-value-4',
      });
      expect(overOneDesc.status).toBe(400);

      expect(s.db.select().from(secretTable).all()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('POST accepts exact boundary lengths (128 / 500) and PATCH rejects oversized updates with 400', async () => {
    const s = bootServer();
    try {
      const path = `/api/teams/${s.team.id}/secrets`;
      const exactName = 'A'.repeat(128);
      const exactDesc = 'D'.repeat(500);

      const createdRes = await req(s.app, 'POST', path, {
        name: exactName,
        description: exactDesc,
        value: 'sk-boundary-secret',
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as {
        id: string;
        name: string;
        description: string;
      };
      expect(created.name).toBe(exactName);
      expect(created.description).toBe(exactDesc);

      const patchLongName = await req(s.app, 'PATCH', `${path}/${created.id}`, {
        name: 'B'.repeat(5000),
      });
      expect(patchLongName.status).toBe(400);

      const patchLongDesc = await req(s.app, 'PATCH', `${path}/${created.id}`, {
        description: 'E'.repeat(5000),
      });
      expect(patchLongDesc.status).toBe(400);

      const row = s.db.select().from(secretTable).all()[0];
      expect(row?.name).toBe(exactName);
      expect(row?.description).toBe(exactDesc);
    } finally {
      s.dispose();
    }
  });

  test('sibling secretRequest schemas enforce the same 128-char name cap', () => {
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'A'.repeat(129),
        scope: 'team',
        description: 'API key for service',
      }).success,
    ).toBe(false);
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'A'.repeat(128),
        scope: 'team',
        description: 'API key for service',
      }).success,
    ).toBe(true);
    expect(
      secretRequestAnswerSchema.safeParse({
        decision: 'decline',
        name: 'A'.repeat(129),
        projectId: null,
      }).success,
    ).toBe(false);
  });
});
