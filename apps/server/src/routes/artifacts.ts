import type { Hono } from 'hono';
import type { AppContext } from '../context.js';
import {
  artifactOfAttachment,
  artifactScopeKey,
  designPageResponse,
  listDesignPages,
  listDesignVersions,
  readDesignVersionHtml,
  requireDesignVersion,
} from '../services/tasks/artifact-versions.js';

export function registerArtifactRoutes(app: Hono, ctx: AppContext): void {
  app.get('/api/todos/:id/design', (c) =>
    c.json({
      pages: listDesignPages(ctx.db, ctx.team.id, c.req.param('id')),
      shareOrigin: null,
    }),
  );

  app.get('/api/todos/:id/design/:fileName/versions', (c) =>
    c.json(listDesignVersions(ctx.db, ctx.team.id, c.req.param('id'), c.req.param('fileName'))),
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

  app.get('/api/attachments/:id/artifact', (c) =>
    c.json(artifactOfAttachment(ctx.db, ctx.team.id, c.req.param('id'))),
  );

  app.get('/api/design/versions/:versionId/page', (c) => {
    const version = requireDesignVersion(ctx.db, ctx.team.id, c.req.param('versionId'));
    const html = readDesignVersionHtml(ctx.db, ctx.attachmentsDir, version);
    return designPageResponse(html, { print: c.req.query('print') === '1' });
  });
}
