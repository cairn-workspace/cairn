import { connectorCardOf, REQUEST_CONNECTOR_TOOL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import type { FetchLike } from '../src/lib/github.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { postConnectorCard } from '../src/runtime/coordinator/connector-cards.js';
import { ensureChief } from '../src/runtime/coordinator/service.js';
import { bootServer, req, seedRoute } from './helpers.js';

const UPDATE_URL = 'https://github.com/settings/installations/777/permissions/update';

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const basePerms = {
  contents: 'write',
  issues: 'write',
  metadata: 'read',
  pull_requests: 'write',
  workflows: 'write',
};

function setup(githubFetch: FetchLike) {
  const s = bootServer({ githubFetch });
  const svc = { db: s.db, hub: s.hub, user: s.user, convHub: s.convHub };
  seedRoute(s, 'coordinator');
  const chiefRow = ensureChief(svc, s.team.id);
  const threadId = `chief-${newUuidv7()}`;
  const ts = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      teamId: s.team.id,
      userId: s.user.id,
      sessionId: newUuidv7(),
      sessionOpenedAt: ts,
      title: 'Coordinator',
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  upsertGithubConnection(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      login: 'octocat',
      accessToken: 'ghu_test_perms_card_tok',
      scope: '',
    },
  );
  const posted = postConnectorCard(svc, {
    teamId: s.team.id,
    threadId,
    projectId: null,
    askedFor: ['owner-msg-1'],
    params: {
      connector: 'github',
      reason: 'permissions',
      description: 'Read CI check runs on pull requests',
      missingPermissions: ['actions:read', 'checks:read'],
      actionUrl: UPDATE_URL,
    },
  });
  const answer = (body: Record<string, unknown>) =>
    req(s.app, 'POST', `/api/teams/${s.team.id}/connector-requests`, body);
  const card = () =>
    connectorCardOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, posted.requestId)).get()?.content,
    );
  const wakes = () =>
    s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).all();
  return { s, posted, answer, card, wakes };
}

describe('GitHub permissions ConnectorCard verification (#9143)', () => {
  test('keeps card open and lists still-missing permissions when not accepted on GitHub', async () => {
    const { s, posted, answer, card, wakes } = setup(async () =>
      jsonRes({
        total_count: 1,
        installations: [
          { id: 777, app_slug: 'cairnwright', target_type: 'User', permissions: basePerms },
        ],
      }),
    );
    try {
      const res = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error?: string; missingPermissions?: string[] };
      expect(body.missingPermissions).toEqual(['actions:read', 'checks:read']);
      expect(body.error).toContain('actions:read');
      expect(body.error).toContain('checks:read');
      expect(card()?.status).toBe('waiting');
      expect(card()?.kind).toBe(REQUEST_CONNECTOR_TOOL);
      expect(wakes()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('settles card and wakes Coordinator once GitHub reports permissions accepted', async () => {
    let accepted = false;
    const { s, posted, answer, card, wakes } = setup(async () =>
      jsonRes({
        total_count: 1,
        installations: [
          {
            id: 777,
            app_slug: 'cairnwright',
            target_type: 'User',
            permissions: accepted
              ? { ...basePerms, actions: 'read', checks: 'read', statuses: 'read' }
              : basePerms,
          },
          {
            id: 888,
            app_slug: 'cairnwright',
            target_type: 'Organization',
            permissions: basePerms,
          },
        ],
      }),
    );
    try {
      const first = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(first.status).toBe(409);
      expect(card()?.status).toBe('waiting');
      expect(wakes()).toHaveLength(0);

      accepted = true;
      const second = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(second.status).toBe(200);
      const body = (await second.json()) as { status: string; reason?: string };
      expect(body.status).toBe('connected');
      expect(body.reason).toBe('permissions');
      expect(card()?.status).toBe('connected');
      expect(wakes()).toHaveLength(1);
    } finally {
      s.dispose();
    }
  });

  test('keeps card open when GitHub cannot be reached', async () => {
    const { s, posted, answer, card, wakes } = setup(async () => {
      throw new Error('ECONNREFUSED');
    });
    try {
      const res = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error?: string; code?: string };
      expect(body.code).toBe('github_permission_check_failed');
      expect(body.error).toMatch(/could not verify github permissions/i);
      expect(card()?.status).toBe('waiting');
      expect(wakes()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('keeps card open when GitHub returns HTTP 503', async () => {
    const { s, posted, answer, card, wakes } = setup(async () =>
      jsonRes({ message: 'Service Unavailable' }, 503),
    );
    try {
      const res = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain('503');
      expect(card()?.status).toBe('waiting');
      expect(wakes()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('keeps card open when GitHub returns no matching installations', async () => {
    const { s, posted, answer, card, wakes } = setup(async () =>
      jsonRes({ total_count: 0, installations: [] }),
    );
    try {
      const res = await answer({ decision: 'connect', requestId: posted.requestId });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain('actions:read');
      expect(body.error).toContain('checks:read');
      expect(card()?.status).toBe('waiting');
      expect(wakes()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('allows declining even when GitHub is unreachable', async () => {
    const { s, posted, answer, card, wakes } = setup(async () => {
      throw new Error('network down');
    });
    try {
      const res = await answer({ decision: 'cancel', requestId: posted.requestId });
      expect(res.status).toBe(200);
      expect(card()?.status).toBe('declined');
      expect(wakes()).toHaveLength(1);
    } finally {
      s.dispose();
    }
  });
});
