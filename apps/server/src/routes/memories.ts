import {
  memoryEditBodySchema,
  memoryEditStopBodySchema,
  patchMemoryBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError, notFound } from '../lib/errors.js';
import {
  listAutoDreamSnapshots,
  undoAutoDreamSnapshot,
} from '../services/memory/memory-autodream.js';
import {
  currentMemoryEdit,
  stopMemoryEdit,
  submitMemoryEdit,
  toMemoryEditRecord,
} from '../services/memory/memory-edit.js';
import {
  canonicalMemoryTopicRenamePath,
  deleteMemoryDocument,
  readMemoryDocument,
  renameMemoryDocument,
  replaceMemoryDocument,
} from '../services/memory/memory-files.js';
import {
  decodeProjectedMemoryId,
  listProjectedMemoryFiles,
  memoryFileRecord,
} from '../services/memory/memory-route-projection.js';
import { assertProjectWritable } from '../services/projects/project-writable.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, svcOf, zodJson, zodQuery } from './helpers.js';

const memoriesQuerySchema = z.object({ includeInvalid: z.string().optional() });
const autoDreamSnapshotsQuerySchema = z.object({ projectId: z.string().min(1).optional() });
const autoDreamUndoBodySchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  snapshotId: z.string().min(1).optional(),
});

export function createMemoryRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:id/memories', conditionalGet(), zodQuery(memoriesQuerySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const memories = listProjectedMemoryFiles(ctx.db, ctx.dataDir, teamId);
      return c.json(memories);
    })
    .get(
      '/api/teams/:id/memories/autodream/snapshots',
      zodQuery(autoDreamSnapshotsQuerySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const query = c.req.valid('query');
        const snapshots = listAutoDreamSnapshots(ctx.dataDir, {
          teamId,
          projectId: query.projectId ?? null,
        });
        return c.json({ snapshots });
      },
    )
    .post('/api/teams/:id/memories/autodream/undo', zodJson(autoDreamUndoBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const projectId = body.projectId ?? null;
      if (projectId !== null) {
        assertProjectWritable(ctx.db, teamId, projectId);
      }
      const result = undoAutoDreamSnapshot(
        { db: ctx.db, dataDir: ctx.dataDir },
        {
          scope: { teamId, projectId },
          ...(body.snapshotId !== undefined ? { snapshotId: body.snapshotId } : {}),
        },
      );
      return c.json(result);
    })
    .post('/api/teams/:id/memory-edits', zodJson(memoryEditBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(submitMemoryEdit({ ...svcOf(ctx), dataDir: ctx.dataDir }, teamId, body), 201);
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
    .patch('/api/teams/:id/memories/:mid', zodJson(patchMemoryBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const mid = c.req.param('mid');
      const projected = decodeProjectedMemoryId(ctx.db, ctx.dataDir, teamId, mid);
      if (projected !== null) {
        if (projected.scope.projectId != null) {
          assertProjectWritable(ctx.db, teamId, projected.scope.projectId);
        }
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
        if (projected.scope.projectId != null) {
          assertProjectWritable(ctx.db, teamId, projected.scope.projectId);
        }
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
