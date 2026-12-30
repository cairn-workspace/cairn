import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  approveProtectedPullRequest,
  assertHumanOwnerApprovalActor,
  isProtectedApprovalPath,
  maybeApproveProtectedSessionPullRequest,
  type ProtectedApprovalAuditEvent,
  type ProtectedApprovalDeps,
  parseGithubPullUrl,
} from '../src/services/integrations/pr-protected-approval.js';

type RecordedCall = {
  method: string;
  url: string;
  body?: unknown;
};

function makeFakeGithubFetch(options: {
  headShaSequence: string[];
  prState?: 'open' | 'closed';
  initialLabels?: string[];
  changedFiles: string[];
  labelPostStatus?: number;
  commentPostStatus?: number;
}) {
  const calls: RecordedCall[] = [];
  let prReadIdx = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, ...(rawBody !== undefined ? { body: rawBody } : {}) });

    if (method === 'GET' && /\/pulls\/\d+$/.test(url)) {
      const sha =
        options.headShaSequence[Math.min(prReadIdx, options.headShaSequence.length - 1)] ??
        options.headShaSequence[0];
      prReadIdx += 1;
      return new Response(
        JSON.stringify({
          state: options.prState ?? 'open',
          head: { sha },
          labels: (options.initialLabels ?? []).map((name) => ({ name })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (method === 'GET' && /\/pulls\/\d+\/files/.test(url)) {
      return new Response(JSON.stringify(options.changedFiles.map((filename) => ({ filename }))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'POST' && /\/issues\/\d+\/labels$/.test(url)) {
      const status = options.labelPostStatus ?? 200;
      return new Response(
        JSON.stringify(
          status >= 400
            ? { message: 'Resource not accessible by integration' }
            : [{ name: 'approved' }],
        ),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }

    if (method === 'DELETE' && /\/issues\/\d+\/labels\/approved$/.test(url)) {
      return new Response(null, { status: 204 });
    }

    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(url)) {
      const status = options.commentPostStatus ?? 201;
      return new Response(
        JSON.stringify(
          status >= 400
            ? { message: 'Resource not accessible by integration' }
            : {
                id: 9001,
                html_url: 'https://github.com/cairn-workspace/cairn/pull/8157#issuecomment-9001',
              },
        ),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ message: `unexpected ${method} ${url}` }), {
      status: 404,
    });
  };
  return { fetchImpl, calls };
}

describe('issue #8157: GitHub App owner-authorized protected-file PR approval', () => {
  test('owner approval on exact headSha applies approved label and posts verifiable audit comment', async () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const { fetchImpl, calls } = makeFakeGithubFetch({
      headShaSequence: [sha, sha],
      changedFiles: [
        'apps/server/src/prompts/coordinator.ts',
        'eval/suites/core/routing.ts',
        'apps/server/src/lib/normal.ts',
      ],
    });
    const audits: ProtectedApprovalAuditEvent[] = [];
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => 'ghs_test_app_token',
      fetchImpl,
      onAudit: (ev) => audits.push(ev),
    };

    const result = await approveProtectedPullRequest(deps, {
      owner: 'cairn-workspace',
      repo: 'cairn',
      prNumber: 8157,
      expectedHeadSha: sha,
      actor: {
        kind: 'human-owner',
        userId: 'usr_owner_1',
        displayName: 'Ian',
        channel: 'desktop',
      },
    });

    expect(result.status).toBe('labeled');
    expect(result.headSha).toBe(sha);
    expect(result.protectedFiles).toEqual([
      'apps/server/src/prompts/coordinator.ts',
      'eval/suites/core/routing.ts',
    ]);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/8157/labels'))).toBe(
      true,
    );
    const commentCall = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/issues/8157/comments'),
    );
    expect(commentCall).toBeDefined();
    const commentBody = (commentCall?.body as { body?: string } | undefined)?.body ?? '';
    expect(commentBody).toContain(sha);
    expect(commentBody).toContain('usr_owner_1');
    expect(audits.some((a) => a.outcome === 'labeled' && a.headSha === sha)).toBe(true);
  });

  test('stale headSha before labeling refuses and strips stale approved label', async () => {
    const expectedSha = '1111111111111111111111111111111111111111';
    const liveSha = '2222222222222222222222222222222222222222';
    const { fetchImpl, calls } = makeFakeGithubFetch({
      headShaSequence: [liveSha],
      initialLabels: ['approved', 'agent:gemini-web'],
      changedFiles: ['apps/server/src/prompts/coordinator.ts'],
    });
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => 'ghs_test_app_token',
      fetchImpl,
    };

    await expect(
      approveProtectedPullRequest(deps, {
        owner: 'cairn-workspace',
        repo: 'cairn',
        prNumber: 8157,
        expectedHeadSha: expectedSha,
        actor: { kind: 'human-owner', userId: 'usr_owner_1', channel: 'mobile' },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'head-sha-mismatch' });

    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/8157/labels'))).toBe(
      false,
    );
    expect(
      calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/issues/8157/labels/approved')),
    ).toBe(true);
  });

  test('headSha moving milliseconds after labeling triggers immediate label rollback', async () => {
    const expectedSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const movedSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const { fetchImpl, calls } = makeFakeGithubFetch({
      headShaSequence: [expectedSha, movedSha],
      changedFiles: ['packages/shared/src/prompts/worker.ts'],
    });
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => 'ghs_test_app_token',
      fetchImpl,
    };

    await expect(
      approveProtectedPullRequest(deps, {
        owner: 'cairn-workspace',
        repo: 'cairn',
        prNumber: 8157,
        expectedHeadSha: expectedSha,
        actor: { kind: 'human-owner', userId: 'usr_owner_1', channel: 'im' },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'head-sha-moved-after-label' });

    expect(
      calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/issues/8157/labels/approved')),
    ).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/8157/comments'))).toBe(
      false,
    );
  });

  test('strict caller ACL hard-rejects worker, coordinator, peer, external, agent, and sentByAgent callers with 403', async () => {
    let tokenRequested = false;
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => {
        tokenRequested = true;
        return 'ghs_never';
      },
      fetchImpl: async () => {
        throw new Error('should not call GitHub API');
      },
    };

    const rejectedActors = [
      { kind: 'worker' as const, userId: 'worker_1' },
      { kind: 'coordinator' as const, userId: 'coord_1' },
      { kind: 'peer' as const, userId: 'peer_1' },
      { kind: 'external' as const, userId: 'ext_1' },
      { kind: 'agent' as const, userId: 'agent_1' },
      { kind: 'human-owner' as const, userId: 'usr_owner_1', sentByAgent: true },
      { kind: 'human-owner' as const, userId: '   ' },
    ];

    for (const actor of rejectedActors) {
      expect(() => assertHumanOwnerApprovalActor(actor)).toThrow(HttpError);
      await expect(
        approveProtectedPullRequest(deps, {
          owner: 'cairn-workspace',
          repo: 'cairn',
          prNumber: 8157,
          expectedHeadSha: 'a'.repeat(40),
          actor,
        }),
      ).rejects.toMatchObject({ status: 403, reason: 'forbidden-approval-caller' });
    }
    expect(tokenRequested).toBe(false);
  });

  test('missing GitHub App issues:write permission fails closed with actionable 403 and audit event', async () => {
    const sha = 'c'.repeat(40);
    const { fetchImpl } = makeFakeGithubFetch({
      headShaSequence: [sha],
      changedFiles: ['apps/nsh/src/components/InlineComposer.tsx'],
      labelPostStatus: 403,
    });
    const audits: ProtectedApprovalAuditEvent[] = [];
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => 'ghs_readonly',
      fetchImpl,
      onAudit: (ev) => audits.push(ev),
    };

    await expect(
      approveProtectedPullRequest(deps, {
        owner: 'cairn-workspace',
        repo: 'cairn',
        prNumber: 8157,
        expectedHeadSha: sha,
        actor: { kind: 'human-owner', userId: 'usr_owner_1', channel: 'desktop' },
      }),
    ).rejects.toMatchObject({ status: 403, reason: 'github-app-missing-issues-write' });

    expect(audits.some((a) => a.outcome === 'permission-denied')).toBe(true);
  });

  test('skips labeling when PR touches no protected paths and parses PR URLs cleanly', async () => {
    const sha = 'd'.repeat(40);
    const { fetchImpl, calls } = makeFakeGithubFetch({
      headShaSequence: [sha],
      changedFiles: ['apps/server/src/services/tasks/task-ship.ts', 'eval/suites/core/foo.test.ts'],
    });
    const deps: ProtectedApprovalDeps = {
      getAppToken: async () => 'ghs_test_app_token',
      fetchImpl,
    };

    const result = await approveProtectedPullRequest(deps, {
      owner: 'cairn-workspace',
      repo: 'cairn',
      prNumber: 8157,
      expectedHeadSha: sha,
      actor: { kind: 'human-owner', userId: 'usr_owner_1', channel: 'desktop' },
    });

    expect(result.status).toBe('skipped-no-protected-files');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(parseGithubPullUrl('https://github.com/cairn-workspace/cairn/pull/8157')).toEqual({
      owner: 'cairn-workspace',
      repo: 'cairn',
      prNumber: 8157,
    });
    expect(parseGithubPullUrl('https://example.com/not-github')).toBeNull();
    expect(isProtectedApprovalPath('apps/server/src/prompts/coordinator.ts')).toBe(true);
    expect(isProtectedApprovalPath('eval/harness/runner.ts')).toBe(true);
    expect(isProtectedApprovalPath('eval/harness/runner.test.ts')).toBe(false);
    expect(isProtectedApprovalPath('apps/server/src/lib/errors.ts')).toBe(false);
  });

  test('L3 SQLite session lookup binds owner approval to session ship.prUrl and exact headSha', async () => {
    const db = openDbWithHandle(':memory:').db;
    const now = 1_750_000_000_000;
    const sha = 'e'.repeat(40);
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
    db.insert(session)
      .values({
        id: 'sess_ship_1',
        teamId: 't1',
        kind: 'worker',
        runtime: 'claude',
        status: 'completed',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
        ship: {
          state: 'shipped',
          headSha: sha,
          prUrl: 'https://github.com/cairn-workspace/cairn/pull/8157',
        },
      } as typeof session.$inferInsert)
      .run();

    const { fetchImpl, calls } = makeFakeGithubFetch({
      headShaSequence: [sha, sha],
      changedFiles: ['apps/server/src/prompts/coordinator.ts'],
    });
    const res = await maybeApproveProtectedSessionPullRequest(
      {
        db,
        getAppToken: async () => 'ghs_sqlite_l3_token',
        fetchImpl,
      },
      {
        sessionId: 'sess_ship_1',
        expectedHeadSha: sha,
        actor: {
          kind: 'human-owner',
          userId: 'usr_owner_1',
          displayName: 'Ian',
          channel: 'desktop',
        },
      },
    );

    expect(res?.status).toBe('labeled');
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/8157/labels'))).toBe(
      true,
    );
    await expect(
      maybeApproveProtectedSessionPullRequest(
        { db, fetchImpl },
        {
          sessionId: 'sess_ship_1',
          expectedHeadSha: sha,
          actor: { kind: 'human-owner', userId: 'usr_owner_1', sentByAgent: true },
        },
      ),
    ).rejects.toMatchObject({ status: 403, reason: 'forbidden-approval-caller' });
  });
});
