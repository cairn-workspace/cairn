import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attachment, designVersion, project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { PREVIEW_CSP } from '../src/services/conversations/preview-tokens.js';
import { bootServer } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

describe('s131: preview-origin token minting and strict-CSP preview serving', () => {
  function seedProjectWithHtmlArtifact(
    srv: TestServer,
    ids: { projectId: string; todoId: string; attachmentId: string; versionId: string },
    html: string,
  ) {
    const at = nowMs();
    srv.db
      .insert(project)
      .values({
        id: ids.projectId,
        teamId: srv.team.id,
        name: `Project ${ids.projectId}`,
      })
      .run();
    srv.db
      .insert(todo)
      .values({
        id: ids.todoId,
        teamId: srv.team.id,
        projectId: ids.projectId,
        title: 'Design preview test',
        phase: 'building',
        phaseAt: at,
        seqNum: 1,
      })
      .run();
    const storageKey = `${ids.attachmentId}.html`;
    mkdirSync(srv.ctx.attachmentsDir, { recursive: true });
    writeFileSync(join(srv.ctx.attachmentsDir, storageKey), html, 'utf8');
    srv.db
      .insert(attachment)
      .values({
        id: ids.attachmentId,
        teamId: srv.team.id,
        createdBy: srv.user.id,
        grantId: `grant_${ids.attachmentId}`,
        scope: 'design',
        storageKey,
        fileName: 'index.html',
        mimeType: 'text/html',
        sizeBytes: Buffer.byteLength(html, 'utf8'),
        status: 'ready',
        createdAt: at,
      })
      .run();
    srv.db
      .insert(designVersion)
      .values({
        id: ids.versionId,
        teamId: srv.team.id,
        todoId: ids.todoId,
        scopeKey: ids.todoId,
        fileName: 'index.html',
        seq: 1,
        attachmentId: ids.attachmentId,
        source: 'agent',
        createdBy: srv.user.id,
        createdAt: at,
      })
      .run();
  }

  it('mints short-lived preview token via POST & GET and serves HTML with strict sandbox CSP (no allow-same-origin)', async () => {
    const srv = bootServer();
    const html = '<!doctype html><html><body><h1>Preview Artifact</h1></body></html>';
    seedProjectWithHtmlArtifact(
      srv,
      { projectId: 'proj_a', todoId: 'todo_a', attachmentId: 'att_a', versionId: 'ver_a' },
      html,
    );

    const postRes = await srv.app.request('/api/projects/proj_a/preview-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: 'ver_a' }),
    });
    expect(postRes.status).toBe(201);
    const minted = (await postRes.json()) as {
      token: string;
      expiresAt: number;
      previewPath: string;
      previewUrl: string;
      csp: string;
    };
    expect(typeof minted.token).toBe('string');
    expect(minted.token.length).toBeGreaterThanOrEqual(24);
    expect(minted.expiresAt).toBeGreaterThan(Date.now());
    expect(minted.csp).toBe(PREVIEW_CSP);
    expect(minted.csp).not.toContain('allow-same-origin');
    expect(minted.previewPath).toContain('/preview/projects/proj_a/versions/ver_a?token=');

    const previewRes = await srv.app.request(minted.previewPath);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toBe(html);
    const csp = previewRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox allow-scripts allow-forms allow-downloads');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('allow-same-origin');
    expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(previewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(previewRes.headers.get('cache-control')).toContain('no-store');

    const getRes = await srv.app.request('/api/projects/proj_a/preview-token?ref=main');
    expect(getRes.status).toBe(200);
    const mintedGet = (await getRes.json()) as { token: string; previewPath: string };
    const bearerRes = await srv.app.request('/preview/projects/proj_a', {
      headers: { authorization: `Bearer ${mintedGet.token}` },
    });
    expect(bearerRes.status).toBe(200);
    expect(await bearerRes.text()).toBe(html);
  });

  it('rejects missing, invalid, cross-project, and expired preview tokens with 401', async () => {
    const srv = bootServer();
    seedProjectWithHtmlArtifact(
      srv,
      { projectId: 'proj_a', todoId: 'todo_a', attachmentId: 'att_a', versionId: 'ver_a' },
      '<h1>A</h1>',
    );
    seedProjectWithHtmlArtifact(
      srv,
      { projectId: 'proj_b', todoId: 'todo_b', attachmentId: 'att_b', versionId: 'ver_b' },
      '<h1>B</h1>',
    );

    const missingRes = await srv.app.request('/preview/projects/proj_a/versions/ver_a');
    expect(missingRes.status).toBe(401);

    const bogusRes = await srv.app.request('/preview/projects/proj_a/versions/ver_a?token=bogus');
    expect(bogusRes.status).toBe(401);

    const postA = await srv.app.request('/api/projects/proj_a/preview-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const { token: tokenA } = (await postA.json()) as { token: string };
    const crossRes = await srv.app.request(
      `/preview/projects/proj_b/versions/ver_b?token=${encodeURIComponent(tokenA)}`,
    );
    expect(crossRes.status).toBe(401);

    const expired = srv.ctx.previewTokens?.issue(
      { teamId: srv.team.id, projectId: 'proj_a', versionId: 'ver_a' },
      { now: Date.now() - 10_000, ttlMs: 1_000 },
    );
    expect(expired).toBeDefined();
    const expiredRes = await srv.app.request(
      `/preview/projects/proj_a/versions/ver_a?token=${encodeURIComponent(expired?.token ?? '')}`,
    );
    expect(expiredRes.status).toBe(401);
  });

  it('rejects cross-project and thread-scoped designVersion in preview-token minting and root preview route', async () => {
    const srv = bootServer();
    seedProjectWithHtmlArtifact(
      srv,
      { projectId: 'proj_a', todoId: 'todo_a', attachmentId: 'att_a', versionId: 'ver_a' },
      '<h1>Project A</h1>',
    );
    seedProjectWithHtmlArtifact(
      srv,
      { projectId: 'proj_b', todoId: 'todo_b', attachmentId: 'att_b', versionId: 'ver_b' },
      '<h1>Secret Project B</h1>',
    );
    const chanRes = await srv.app.request(`/api/teams/${srv.team.id}/chief/channels/proj_a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(chanRes.status).toBe(201);
    const { id: threadId } = (await chanRes.json()) as { id: string };
    const at = nowMs();
    const threadHtml = '<h1>Coordinator Thread Secret</h1>';
    const threadKey = 'att_thread.html';
    mkdirSync(srv.ctx.attachmentsDir, { recursive: true });
    writeFileSync(join(srv.ctx.attachmentsDir, threadKey), threadHtml, 'utf8');
    srv.db
      .insert(attachment)
      .values({
        id: 'att_thread',
        teamId: srv.team.id,
        createdBy: srv.user.id,
        grantId: 'grant_att_thread',
        scope: 'design',
        storageKey: threadKey,
        fileName: 'index.html',
        mimeType: 'text/html',
        sizeBytes: Buffer.byteLength(threadHtml, 'utf8'),
        status: 'ready',
        createdAt: at,
      })
      .run();
    srv.db
      .insert(designVersion)
      .values({
        id: 'ver_thread',
        teamId: srv.team.id,
        todoId: null,
        threadId,
        scopeKey: `thread:${threadId}`,
        fileName: 'index.html',
        seq: 1,
        attachmentId: 'att_thread',
        source: 'agent',
        createdBy: srv.user.id,
        createdAt: at,
      })
      .run();

    const postCross = await srv.app.request('/api/projects/proj_a/preview-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: 'ver_b' }),
    });
    expect(postCross.status).toBe(404);

    const getCross = await srv.app.request('/api/projects/proj_a/preview-token?versionId=ver_b');
    expect(getCross.status).toBe(404);

    const postThread = await srv.app.request('/api/projects/proj_a/preview-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: 'ver_thread' }),
    });
    expect(postThread.status).toBe(404);

    const getThread = await srv.app.request(
      '/api/projects/proj_a/preview-token?versionId=ver_thread',
    );
    expect(getThread.status).toBe(404);

    const forgedCross = srv.ctx.previewTokens?.issue({
      teamId: srv.team.id,
      projectId: 'proj_a',
      versionId: 'ver_b',
    });
    expect(forgedCross).toBeDefined();
    const rootCrossRes = await srv.app.request(
      `/preview/projects/proj_a?token=${encodeURIComponent(forgedCross?.token ?? '')}`,
    );
    expect(rootCrossRes.status).toBe(404);

    const forgedThread = srv.ctx.previewTokens?.issue({
      teamId: srv.team.id,
      projectId: 'proj_a',
      versionId: 'ver_thread',
    });
    expect(forgedThread).toBeDefined();
    const rootThreadRes = await srv.app.request(
      `/preview/projects/proj_a?token=${encodeURIComponent(forgedThread?.token ?? '')}`,
    );
    expect(rootThreadRes.status).toBe(404);

    const validPost = await srv.app.request('/api/projects/proj_a/preview-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: 'ver_a' }),
    });
    expect(validPost.status).toBe(201);
    const { token: validToken } = (await validPost.json()) as { token: string };
    const rootValidRes = await srv.app.request(
      `/preview/projects/proj_a?token=${encodeURIComponent(validToken)}`,
    );
    expect(rootValidRes.status).toBe(200);
    expect(await rootValidRes.text()).toBe('<h1>Project A</h1>');
  });
});
