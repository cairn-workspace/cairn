import {
  bindGithubConnectorBodySchema,
  composioConnectBodySchema,
  composioKeyBodySchema,
  connectorRequestAnswerSchema,
  createMcpConnectorBodySchema,
  patchMcpConnectorBodySchema,
  REMOTE_MCP_DIRECTORY,
  startGithubConnectorDeviceBodySchema,
  startMcpConnectorOAuthBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { startMcpConnectorAuthorize } from '../../accounts/providers/oauth.js';
import {
  deleteComposioKey,
  readComposioKey,
  saveComposioKey,
  verifyComposioKey,
} from '../../integrations/composio.js';
import {
  connectComposioApp,
  listComposioApps,
  removeComposioApp,
} from '../../integrations/composio-connectors.js';
import { checkGithubInstallationPermissions } from '../../integrations/github-app-permissions.js';
import { hasGithubConnection } from '../../integrations/github-connection.js';
import { adoptGithubProfile } from '../../integrations/github-profile.js';
import {
  bindGithubConnector,
  cancelGithubConnectorDevice,
  githubConnectorAvailability,
  githubConnectorTarget,
  pollGithubConnectorDevice,
  startGithubConnectorDevice,
} from '../../integrations/mcp-github-connector.js';
import { localMcpEntries } from '../../integrations/mcp-local.js';
import {
  checkMcpConnector,
  connectorRow,
  createMcpConnector,
  deleteMcpConnector,
  listMcpConnectors,
  toConnectorRecord,
  updateMcpConnector,
} from '../../integrations/mcp-servers.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { settleInteractionCard } from '../../runtime/coordinator/interaction-card-settlement.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody, requestOrigin, requireTeam, svcOf, zodJson } from '../helpers.js';
import {
  composioDepsOf,
  connectionDeviceDepsOf,
  githubPermissionDepsOf,
  mcpDepsOf,
  oauthDepsOf,
  refreshConnectorIconsOf,
} from './deps.js';

export function createMcpConnectorResourceRoutes(ctx: AppContext) {
  const mcpDeps = () => mcpDepsOf(ctx);
  const composioDeps = () => composioDepsOf(ctx);
  const oauthDeps = () => oauthDepsOf(ctx);
  const connectionDeviceDeps = () => connectionDeviceDepsOf(ctx);
  const refreshConnectorIcons = () => refreshConnectorIconsOf(ctx);

  const core = new Hono()
    .get('/api/teams/:id/mcp-connectors/directory', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        remoteMcp: REMOTE_MCP_DIRECTORY,
        composioConfigured: readComposioKey(composioDeps().composio, teamId) !== null,
      });
    })

    .get('/api/teams/:id/mcp-connectors/composio', conditionalGet(), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await listComposioApps(composioDeps(), teamId));
    })

    .put('/api/teams/:id/mcp-connectors/composio/key', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(composioKeyBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const deps = composioDeps().composio;
      await verifyComposioKey(deps, body.apiKey);
      saveComposioKey(deps, teamId, body.apiKey);
      return c.json({ configured: true });
    })

    .delete('/api/teams/:id/mcp-connectors/composio/key', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      deleteComposioKey(composioDeps().composio, teamId);
      return c.body(null, 204);
    })

    .post('/api/teams/:id/mcp-connectors/composio/connect', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(composioConnectBodySchema, (await jsonBody(c)) ?? {}, 'body');
      return c.json(await connectComposioApp(composioDeps(), teamId, body));
    })

    .get('/api/teams/:id/mcp-connectors', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      refreshConnectorIcons();
      return c.json(listMcpConnectors(mcpDeps(), teamId));
    })

    .get('/api/teams/:id/mcp-connectors/local', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(localMcpEntries(mcpDeps(), teamId));
    })

    .post('/api/teams/:id/mcp-connectors', zodJson(createMcpConnectorBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const created = createMcpConnector(mcpDeps(), teamId, body);
      refreshConnectorIcons();
      return c.json(await checkMcpConnector(mcpDeps(), teamId, created.id), 201);
    })

    .patch(
      '/api/teams/:id/mcp-connectors/:cid',
      zodJson(patchMcpConnectorBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        const { record, targetChanged } = updateMcpConnector(
          mcpDeps(),
          teamId,
          c.req.param('cid'),
          body,
        );
        refreshConnectorIcons();
        return c.json(
          targetChanged ? await checkMcpConnector(mcpDeps(), teamId, record.id) : record,
        );
      },
    )

    .delete('/api/teams/:id/mcp-connectors/:cid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const cid = c.req.param('cid');
      const row = connectorRow(mcpDeps(), teamId, cid);
      if (row.authKind === 'composio') {
        if (!(await removeComposioApp(composioDeps(), teamId, cid))) {
          throw notFound(`mcp connector ${cid}`);
        }
        return c.body(null, 204);
      }
      if (!deleteMcpConnector(mcpDeps(), teamId, cid)) throw notFound(`mcp connector ${cid}`);
      return c.body(null, 204);
    })

    .post('/api/teams/:id/mcp-connectors/oauth/start', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startMcpConnectorOAuthBodySchema, await jsonBody(c), 'body');
      return c.json(
        await startMcpConnectorAuthorize(oauthDeps(), {
          teamId,
          origin: c.req.header('origin') ?? requestOrigin(c),
          body,
        }),
      );
    });

  const relayAndGithub = new Hono()

    .get('/api/teams/:id/mcp-connectors/github', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(githubConnectorAvailability(mcpDeps(), teamId));
    })

    .post('/api/teams/:id/mcp-connectors/github/bind', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(bindGithubConnectorBodySchema, (await jsonBody(c)) ?? {}, 'body');
      if (!hasGithubConnection(ctx.db, teamId)) throw new HttpError(409, 'connect GitHub first');
      const deps = mcpDeps();
      const target = githubConnectorTarget(deps, teamId, body.connectorId);
      const id = bindGithubConnector(deps, teamId, target);
      try {
        await checkMcpConnector(deps, teamId, id);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
      }
      return c.json(toConnectorRecord(deps, connectorRow(deps, teamId, id)), 201);
    })

    .post('/api/teams/:id/mcp-connectors/github/device', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(
        startGithubConnectorDeviceBodySchema,
        (await jsonBody(c)) ?? {},
        'body',
      );
      return c.json(
        await startGithubConnectorDevice(mcpDeps(), connectionDeviceDeps(), {
          teamId,
          userId: ctx.user.id,
          connectorId: body.connectorId,
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/github/device/:attempt', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const result = await pollGithubConnectorDevice(mcpDeps(), connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      if (result.status === 'complete') adoptGithubProfile(ctx, teamId);
      return c.json(result);
    })

    .delete('/api/teams/:id/mcp-connectors/github/device/:attempt', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      cancelGithubConnectorDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      return c.body(null, 204);
    });

  const requests = new Hono().post(
    '/api/teams/:id/connector-requests',
    zodJson(connectorRequestAnswerSchema),
    async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      const settled = await settleInteractionCard(
        { ...svcOf(ctx), reposDir: ctx.reposDir },
        {
          kind: 'connector',
          teamId,
          answer: body,
          checkGithubPermissions: (installationId) =>
            checkGithubInstallationPermissions(githubPermissionDepsOf(ctx), teamId, {
              force: true,
              ...(installationId !== undefined ? { installationId } : {}),
            }),
        },
      );
      return c.json(settled.kind === 'connector' ? settled.card : null);
    },
  );

  return new Hono().route('/', core).route('/', relayAndGithub).route('/', requests);
}
