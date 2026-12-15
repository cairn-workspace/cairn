import {
  memoryEditBodySchema,
  memoryEditStopBodySchema,
  memoryImportBodySchema,
  patchMemoryBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { HttpError, notFound } from './lib/errors.js';
import { requireTeam, svcOf, zodJson, zodQuery } from './routes-helpers.js';
import {
  currentMemoryEdit,
  stopMemoryEdit,
  submitMemoryEdit,
  toMemoryEditRecord,
} from './services/memory-edit.js';
import {
  canonicalMemoryTopicRenamePath,
  deleteMemoryDocument,
  readMemoryDocument,
  renameMemoryDocument,
  replaceMemoryDocument,
} from './services/memory-files.js';
import {
  importMemoryFile,
  listMemoryImportCandidates,
  repoReaderOf,
} from './services/memory-import.js';
import {
  decodeProjectedMemoryId,
  listProjectedMemoryFiles,
  memoryFileRecord,
} from './services/memory-route-projection.js';

const memoriesQuerySchema = z.object({ includeInvalid: z.string().optional() });

export function createMemoryRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:id/memories', zodQuery(memoriesQuerySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const memories = listProjectedMemoryFiles(ctx.db, ctx.dataDir, teamId);
      return c.json(memories);
    })
    .post('/api/teams/:id/memory-edits', zodJson(memoryEditBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(submitMemoryEdit(svcOf(ctx), teamId, body), 201);
    })
    .get('/api/teams/:id/memory-edits/current', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const row = currentMemoryEdit(ctx.db, teamId);
      return c.json(row === undefined ? null : toMemoryEditRecord(ctx.db, row));
    })
    .post('/api/teams/:id/memory-edits/:eid/stop', zodJson(memoryEditStopBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(stopMemoryEdit(svcOf(ctx), teamId, c.req.param('eid'), body.attempt));
    })
    .get('/api/teams/:id/memory-imports/candidates', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        candidates: await listMemoryImportCandidates(
          ctx.db,
          teamId,
          repoReaderOf({
            ...ctx,
            box: ctx.secretBox,
            githubApp: ctx.mcpGithubApp,
          }),
        ),
      });
    })
    .post('/api/teams/:id/memory-imports', zodJson(memoryImportBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(
        {
          result: await importMemoryFile(
            ctx.db,
            teamId,
            body,
            repoReaderOf({
              ...ctx,
              box: ctx.secretBox,
              githubApp: ctx.mcpGithubApp,
            }),
          ),
        },
        201,
      );
    })
    .patch('/api/teams/:id/memories/:mid', zodJson(patchMemoryBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const mid = c.req.param('mid');
      const projected = decodeProjectedMemoryId(ctx.db, ctx.dataDir, teamId, mid);
      if (projected !== null) {
        let file = projected.file;
        let renameDestination: string | null = null;
        if (body.title !== undefined && body.title !== file.title) {
          if (file.kind === 'index') {
            throw new HttpError(400, 'memory file name cannot be changed here');
          }
          const destination = canonicalMemoryTopicRenamePath(body.title);
          if (destination !== file.relPath) {
            if (readMemoryDocument(ctx.dataDir, projected.scope, destination) !== null) {
              throw new HttpError(409, `memory file ${destination} already exists`);
            }
            renameDestination = destination;
          }
        }
        if (body.content !== undefined) {
          file = replaceMemoryDocument(
            { db: ctx.db, dataDir: ctx.dataDir },
            {
              scope: projected.scope,
              relPath: file.relPath,
              expectedBaseVersion: file.sha256,
              content: body.content,
              actor: 'owner',
            },
          );
        }
        if (renameDestination !== null) {
          file = renameMemoryDocument(
            { db: ctx.db, dataDir: ctx.dataDir },
            {
              scope: projected.scope,
              fromRelPath: file.relPath,
              toRelPath: renameDestination,
              expectedBaseVersion: file.sha256,
              actor: 'owner',
            },
          );
        }
        return c.json(memoryFileRecord(file));
      }
      throw notFound(`memory ${mid}`);
    })
    .delete('/api/teams/:id/memories/:mid', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const projected = decodeProjectedMemoryId(ctx.db, ctx.dataDir, teamId, c.req.param('mid'));
      if (projected !== null) {
        deleteMemoryDocument(
          { db: ctx.db, dataDir: ctx.dataDir },
          {
            scope: projected.scope,
            relPath: projected.file.relPath,
            expectedBaseVersion: projected.file.sha256,
            actor: 'owner',
          },
        );
        return c.body(null, 204);
      }
      throw notFound(`memory ${c.req.param('mid')}`);
    });
}
