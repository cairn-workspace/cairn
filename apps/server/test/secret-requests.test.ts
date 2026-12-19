import {
  SECRET_REQUEST_NOT_SAVED,
  SECRET_REQUEST_REFUSED_PREFIX,
  secretRequestSaved,
} from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { holdSecretRequest } from '../src/services/integrations/secret-requests.js';
import { bootServer, postProject, type TestServer } from './helpers.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

function boot() {
  const s = bootServer({ authToken: null });
  server = s;
  return s;
}

describe('holdSecretRequest upfront validation (#5495)', () => {
  test('refuses reserved env names immediately without waiting', async () => {
    const s = boot();
    for (const name of ['PATH', 'NODE_OPTIONS']) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50);
      try {
        expect(
          await holdSecretRequest(
            s.db,
            {
              teamId: s.team.id,
              stepId: 'step-a',
              params: { name, scope: 'team', description: 'Needs reserved var.' },
            },
            { pollMs: 5, signal: controller.signal },
          ),
        ).toMatch(new RegExp(`^${SECRET_REQUEST_REFUSED_PREFIX}.*reserved`));
      } finally {
        clearTimeout(timer);
      }
    }
  });

  test('refuses unknown and archived projects immediately while accepting active projects', async () => {
    const s = boot();
    const unknown = await holdSecretRequest(
      s.db,
      {
        teamId: s.team.id,
        stepId: 'step-a',
        params: {
          name: 'ACME_API_KEY',
          scope: 'project',
          projectId: 'missing-proj',
          description: 'Needs project key.',
        },
      },
      { pollMs: 5 },
    );
    expect(unknown).toMatch(new RegExp(`^${SECRET_REQUEST_REFUSED_PREFIX}.*not found`));

    const activeId = await postProject(s.app, 'active-proj');
    const activePending = holdSecretRequest(
      s.db,
      {
        teamId: s.team.id,
        stepId: 'step-a',
        params: {
          name: 'ACME_API_KEY',
          scope: 'project',
          projectId: activeId,
          description: 'Needs active project key.',
        },
      },
      { pollMs: 5 },
    );
    await vi.waitFor(async () => {
      const res = await s.app.request(`/api/teams/${s.team.id}/secret-requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'save',
          name: 'ACME_API_KEY',
          projectId: activeId,
          value: 'active-secret-val',
        }),
      });
      expect(res.status).toBe(200);
    });
    expect(await activePending).toBe(secretRequestSaved('ACME_API_KEY', 'project'));

    const archiveRes = await s.app.request(`/api/projects/${activeId}/archive`, {
      method: 'POST',
    });
    expect(archiveRes.status).toBe(200);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      const archived = await holdSecretRequest(
        s.db,
        {
          teamId: s.team.id,
          stepId: 'step-a',
          params: {
            name: 'ACME_API_KEY',
            scope: 'project',
            projectId: activeId,
            description: 'Needs archived project key.',
          },
        },
        { pollMs: 5, signal: controller.signal },
      );
      expect(archived).not.toBe(SECRET_REQUEST_NOT_SAVED);
      expect(archived).toMatch(new RegExp(`^${SECRET_REQUEST_REFUSED_PREFIX}.*archived`));
    } finally {
      clearTimeout(timer);
    }
  });
});
