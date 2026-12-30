import {
  isComposioSecretName,
  type SecretListEntry,
  secretRequestAnswerSchema,
  setSecretBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { notFound } from '../../lib/errors.js';
import { settleInteractionCard } from '../../services/coordinator/interaction-card-settlement.js';
import {
  invalidateComposioToolkitCache,
  readComposioKey,
} from '../../services/integrations/composio.js';
import {
  createSecret,
  deleteSecret,
  listSecretAudits,
  listSecretsWithEnvValues,
  updateSecret,
} from '../../services/integrations/secrets.js';
import type { AppContext } from '../../system/context.js';
import { patchSecretBodySchema, requireTeam, svcOf, zodJson } from '../helpers.js';
import { composioDepsOf } from './deps.js';

export function createSecretResourceRoutes(ctx: AppContext) {
  const keysvc = { db: ctx.db, box: ctx.secretBox };
  const composioDeps = () => composioDepsOf(ctx);

  return new Hono()
    .get('/api/teams/:id/secrets', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      const secrets: SecretListEntry[] = listSecretsWithEnvValues(keysvc, teamId);
      return c.json(secrets);
    })

    .get('/api/teams/:id/secrets/audit', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(listSecretAudits(ctx.db, teamId));
    })

    .post('/api/teams/:id/secrets', zodJson(setSecretBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = createSecret(keysvc, {
        teamId,
        name: body.name,
        description: body.description ?? null,
        value: body.value,
        projectId: body.projectId ?? null,
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.delivery !== undefined ? { delivery: body.delivery } : {}),
        ...(body.http !== undefined ? { http: body.http } : {}),
      });
      if (isComposioSecretName(record.name)) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.json(record, 201);
    })

    .patch('/api/teams/:id/secrets/:sid', zodJson(patchSecretBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const hadComposioKey = readComposioKey(composioDeps().composio, teamId) !== null;
      const updated = updateSecret(keysvc, teamId, c.req.param('sid'), body);
      if (
        isComposioSecretName(updated.name) ||
        (hadComposioKey && readComposioKey(composioDeps().composio, teamId) === null)
      ) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.json(updated);
    })

    .delete('/api/teams/:id/secrets/:sid', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const hadComposioKey = readComposioKey(composioDeps().composio, teamId) !== null;
      if (!deleteSecret(keysvc, teamId, c.req.param('sid'))) {
        throw notFound(`secret ${c.req.param('sid')}`);
      }
      if (hadComposioKey && readComposioKey(composioDeps().composio, teamId) === null) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.body(null, 204);
    })

    .post('/api/teams/:id/secret-requests', zodJson(secretRequestAnswerSchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      const settled = await settleInteractionCard(
        { ...svcOf(ctx), reposDir: ctx.reposDir },
        {
          kind: 'secret',
          teamId,
          answer: body,
          secretDeps: {
            ...svcOf(ctx),
            ...keysvc,
            ...(ctx.webSearchFetch !== undefined ? { fetchImpl: ctx.webSearchFetch } : {}),
          },
        },
      );
      const answered =
        settled.kind === 'secret'
          ? settled.result
          : { outcome: 'rejected' as const, error: 'unexpected settlement result' };
      if (answered.outcome === 'settled' && isComposioSecretName(answered.card.name)) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.json(answered);
    });
}
