import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppContext } from '../context.js';
import { designVersion, todo } from '../db/schema.js';
import { previewHtmlResponse } from '../services/conversations/preview-tokens.js';
import {
  readDesignVersionHtml,
  requireDesignVersion,
} from '../services/tasks/artifact-versions.js';

function extractPreviewToken(
  authHeader: string | undefined,
  queryToken: string | undefined,
): string {
  const fromQuery = queryToken?.trim();
  if (fromQuery) return fromQuery;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader ?? '');
  return match?.[1]?.trim() ?? '';
}

export function createPreviewRoutes(ctx: AppContext): Hono {
  return new Hono()
    .get('/preview/projects/:projectId/versions/:versionId', (c) => {
      const token = extractPreviewToken(c.req.header('authorization'), c.req.query('token'));
      const rec = ctx.previewTokens?.verify(token) ?? null;
      const projectId = c.req.param('projectId');
      const versionId = c.req.param('versionId');
      if (
        rec === null ||
        rec.teamId !== ctx.team.id ||
        rec.projectId !== projectId ||
        (rec.versionId !== undefined && rec.versionId !== versionId)
      ) {
        return c.json({ error: 'Invalid or expired preview token' }, 401);
      }
      const version = requireDesignVersion(ctx.db, ctx.team.id, versionId);
      if (version.todoId === null) {
        return c.json({ error: 'Design version does not belong to project' }, 404);
      }
      const todoRow = ctx.db
        .select({ projectId: todo.projectId })
        .from(todo)
        .where(and(eq(todo.id, version.todoId), eq(todo.teamId, ctx.team.id)))
        .get();
      if (todoRow?.projectId !== projectId) {
        return c.json({ error: 'Design version does not belong to project' }, 404);
      }
      const html = readDesignVersionHtml(ctx.db, ctx.attachmentsDir, version);
      return previewHtmlResponse(html);
    })
    .get('/preview/projects/:projectId', (c) => {
      const token = extractPreviewToken(c.req.header('authorization'), c.req.query('token'));
      const rec = ctx.previewTokens?.verify(token) ?? null;
      const projectId = c.req.param('projectId');
      if (rec === null || rec.teamId !== ctx.team.id || rec.projectId !== projectId) {
        return c.json({ error: 'Invalid or expired preview token' }, 401);
      }
      if (rec.versionId !== undefined) {
        const version = requireDesignVersion(ctx.db, ctx.team.id, rec.versionId);
        const html = readDesignVersionHtml(ctx.db, ctx.attachmentsDir, version);
        return previewHtmlResponse(html);
      }
      const latest = ctx.db
        .select({
          id: designVersion.id,
          teamId: designVersion.teamId,
          todoId: designVersion.todoId,
          fileName: designVersion.fileName,
          seq: designVersion.seq,
          attachmentId: designVersion.attachmentId,
          createdAt: designVersion.createdAt,
        })
        .from(designVersion)
        .innerJoin(todo, eq(designVersion.todoId, todo.id))
        .where(and(eq(designVersion.teamId, ctx.team.id), eq(todo.projectId, projectId)))
        .orderBy(desc(designVersion.createdAt))
        .get();
      if (!latest) return c.json({ error: 'No preview artifact found for project' }, 404);
      const html = readDesignVersionHtml(ctx.db, ctx.attachmentsDir, latest);
      return previewHtmlResponse(html);
    });
}
