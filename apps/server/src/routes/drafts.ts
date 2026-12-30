import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import {
  COMPOSER_DRAFT_MAX_CHARS,
  COMPOSER_DRAFT_SCOPE_RE,
  readComposerDraft,
  writeComposerDraft,
} from '../services/conversations/composer-drafts.js';
import { readComposerHistory } from '../services/conversations/composer-history.js';
import { oarStreamStoreOf } from '../services/oar/oar-worker-dispatch-context.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, zodJson } from './helpers.js';

const putDraftBodySchema = z.object({ content: z.string().max(COMPOSER_DRAFT_MAX_CHARS) });

export function createDraftRoutes(ctx: AppContext) {
  function ownerOf(teamId: string, scope: string) {
    const resolvedTeamId = requireTeam(ctx, teamId);
    if (!COMPOSER_DRAFT_SCOPE_RE.test(scope)) throw new HttpError(400, 'invalid draft scope');
    return { teamId: resolvedTeamId, userId: ctx.user.id, scope };
  }

  return new Hono()
    .get('/api/teams/:id/composer-history', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        readComposerHistory(
          ctx.db,
          { teamId, userId: ctx.user.id },
          { store: oarStreamStoreOf(ctx) },
        ),
      );
    })
    .get('/api/teams/:id/drafts/:scope', (c) =>
      c.json(readComposerDraft(ctx.db, ownerOf(c.req.param('id'), c.req.param('scope')))),
    )
    .put('/api/teams/:id/drafts/:scope', zodJson(putDraftBodySchema), (c) => {
      const owner = ownerOf(c.req.param('id'), c.req.param('scope'));
      const body = c.req.valid('json');
      return c.json(writeComposerDraft(ctx.db, owner, body.content));
    });
}
