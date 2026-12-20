import { artifactNoteCreateSchema } from '@cairn/shared';
import { Hono } from 'hono';
import type { AppContext } from '../context.js';
import {
  createArtifactNote,
  deleteArtifactNote,
  listArtifactNotes,
} from '../services/artifacts/artifact-notes.js';
import { requireTeam, zodJson } from './helpers.js';

export function createArtifactNoteRoutes(ctx: AppContext) {
  const ownerOf = (teamId: string) => ({ teamId: requireTeam(ctx, teamId), userId: ctx.user.id });
  return new Hono()
    .get('/api/teams/:id/artifact-notes', (c) =>
      c.json(listArtifactNotes(ctx.db, ownerOf(c.req.param('id')))),
    )
    .post('/api/teams/:id/artifact-notes', zodJson(artifactNoteCreateSchema), (c) =>
      c.json(createArtifactNote(ctx.db, ownerOf(c.req.param('id')), c.req.valid('json')), 201),
    )
    .delete('/api/teams/:id/artifact-notes/:noteId', (c) => {
      deleteArtifactNote(ctx.db, ownerOf(c.req.param('id')), c.req.param('noteId'));
      return c.body(null, 204);
    });
}
