import {
  artifactNoteCreateSchema,
  artifactNoteListQuerySchema,
  artifactNoteUpdateSchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import {
  createArtifactNote,
  deleteArtifactNote,
  listArtifactNotes,
  updateArtifactNote,
} from '../services/artifacts/artifact-notes.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, zodJson, zodQuery } from './helpers.js';

export function createArtifactNoteRoutes(ctx: AppContext) {
  const ownerOf = (teamId: string) => ({ teamId: requireTeam(ctx, teamId), userId: ctx.user.id });
  return new Hono()
    .get('/api/teams/:id/artifact-notes', zodQuery(artifactNoteListQuerySchema), (c) =>
      c.json(listArtifactNotes(ctx.db, ownerOf(c.req.param('id')), c.req.valid('query'))),
    )
    .post('/api/teams/:id/artifact-notes', zodJson(artifactNoteCreateSchema), (c) =>
      c.json(createArtifactNote(ctx.db, ownerOf(c.req.param('id')), c.req.valid('json')), 201),
    )
    .patch('/api/teams/:id/artifact-notes/:noteId', zodJson(artifactNoteUpdateSchema), (c) =>
      c.json(
        updateArtifactNote(
          ctx.db,
          ownerOf(c.req.param('id')),
          c.req.param('noteId'),
          c.req.valid('json'),
        ),
      ),
    )
    .delete('/api/teams/:id/artifact-notes/:noteId', (c) => {
      deleteArtifactNote(ctx.db, ownerOf(c.req.param('id')), c.req.param('noteId'));
      return c.body(null, 204);
    });
}
