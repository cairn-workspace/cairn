import { artifactUserVersionSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { listTeamArtifacts } from '../runtime/tasks/artifact-list.js';
import {
  artifactOfAttachment,
  artifactScopeKey,
  designPageResponse,
  listDesignPages,
  listDesignVersions,
  readDesignVersionHtml,
  requireDesignVersion,
  saveUserVersion,
} from '../runtime/tasks/artifact-versions.js';
import { requireTeamTodo } from '../runtime/tasks/tool-guards.js';
import type { AppContext } from '../system/context.js';
import { zodJson } from './helpers.js';

export function createArtifactRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  app.get('/api/artifacts', (c) =>
    c.json({
      entries: listTeamArtifacts(ctx.db, ctx.team.id, {
        archived: c.req.query('archived') === '1',
      }),
    }),
  );

  app.get('/api/todos/:id/design', (c) => {
    const id = c.req.param('id');
    requireTeamTodo(ctx.db, id, ctx.team.id);
    return c.json({
      pages: listDesignPages(ctx.db, ctx.team.id, id),
      shareOrigin: null,
    });
  });

  app.get('/api/todos/:id/design/:fileName/versions', (c) =>
    c.json(listDesignVersions(ctx.db, ctx.team.id, c.req.param('id'), c.req.param('fileName'))),
  );

  app.post('/api/todos/:id/design/:fileName/versions', zodJson(artifactUserVersionSchema), (c) =>
    c.json(
      saveUserVersion(ctx, {
        teamId: ctx.team.id,
        scopeKey: artifactScopeKey({ todoId: c.req.param('id') }),
        fileName: c.req.param('fileName'),
        userId: ctx.user.id,
        ...c.req.valid('json'),
      }),
      201,
    ),
  );

  app.get('/api/threads/:id/design', (c) =>
    c.json({
      pages: listDesignPages(
        ctx.db,
        ctx.team.id,
        artifactScopeKey({ threadId: c.req.param('id') }),
      ),
      shareOrigin: null,
    }),
  );

  app.get('/api/threads/:id/design/:fileName/versions', (c) =>
    c.json(
      listDesignVersions(
        ctx.db,
        ctx.team.id,
        artifactScopeKey({ threadId: c.req.param('id') }),
        c.req.param('fileName'),
      ),
    ),
  );

  app.post('/api/threads/:id/design/:fileName/versions', zodJson(artifactUserVersionSchema), (c) =>
    c.json(
      saveUserVersion(ctx, {
        teamId: ctx.team.id,
        scopeKey: artifactScopeKey({ threadId: c.req.param('id') }),
        fileName: c.req.param('fileName'),
        userId: ctx.user.id,
        ...c.req.valid('json'),
      }),
      201,
    ),
  );

  app.get('/api/attachments/:id/artifact', (c) =>
    c.json(artifactOfAttachment(ctx.db, ctx.team.id, c.req.param('id'))),
  );

  app.get('/api/design/versions/:versionId/page', (c) => {
    const version = requireDesignVersion(ctx.db, ctx.team.id, c.req.param('versionId'));
    const html = readDesignVersionHtml(ctx.db, ctx.attachmentsDir, version);
    return designPageResponse(html, { print: c.req.query('print') === '1' });
  });
  return app;
}
