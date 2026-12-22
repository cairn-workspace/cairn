import {
  bindGithubConnectorBodySchema,
  composioConnectBodySchema,
  composioKeyBodySchema,
  createMcpConnectorBodySchema,
  importLocalMcpBodySchema,
  mcpOAuthRelayCancelBodySchema,
  mcpOAuthRelayCompleteBodySchema,
  nonBlankText,
  patchMcpConnectorBodySchema,
  REMOTE_MCP_DIRECTORY,
  startGithubConnectorDeviceBodySchema,
  startMcpConnectorOAuthBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import {
  deleteComposioKey,
  readComposioKey,
  saveComposioKey,
  verifyComposioKey,
} from '../../services/integrations/composio.js';
import {
  completeComposioApp,
  connectComposioApp,
  listComposioApps,
  removeComposioApp,
} from '../../services/integrations/composio-connectors.js';
import { hasGithubConnection } from '../../services/integrations/github-connection.js';
import { adoptGithubProfile } from '../../services/integrations/github-profile.js';
import {
  bindGithubConnector,
  cancelGithubConnectorDevice,
  githubConnectorAvailability,
  githubConnectorInstalled,
  githubConnectorTarget,
  pollGithubConnectorDevice,
  startGithubConnectorDevice,
} from '../../services/integrations/mcp-github-connector.js';
import { importLocalMcp, localMcpEntries } from '../../services/integrations/mcp-local.js';
import { parseMcpPaste } from '../../services/integrations/mcp-paste-parser.js';
import {
  checkMcpConnector,
  connectorRow,
  createMcpConnector,
  deleteMcpConnector,
  listMcpConnectors,
  parseAndProbeMcpPaste,
  publicOAuthFetch,
  toConnectorRecord,
  updateMcpConnector,
} from '../../services/integrations/mcp-servers.js';
import {
  cancelMcpOAuthRelay,
  completeMcpOAuthRelay,
  getMcpOAuthRelayStatus,
  startMcpConnectorAuthorize,
  startMcpOAuthRelay,
} from '../../services/providers/oauth.js';
import { jsonBody, requestOrigin, requireTeam, zodJson } from '../helpers.js';
import {
  composioDepsOf,
  connectionDeviceDepsOf,
  mcpDepsOf,
  oauthDepsOf,
  refreshConnectorIconsOf,
  relayCallerKeyOf,
} from './deps.js';

export function createMcpConnectorResourceRoutes(ctx: AppContext) {
  const mcpDeps = () => mcpDepsOf(ctx);
  const composioDeps = () => composioDepsOf(ctx);
  const oauthDeps = () => oauthDepsOf(ctx);
  const connectionDeviceDeps = () => connectionDeviceDepsOf(ctx);
  const refreshConnectorIcons = () => refreshConnectorIconsOf(ctx);

  const core = new Hono()
    .post(
      '/api/teams/:id/mcp-servers/parse-paste',
      zodJson(
        z.object({
          input: nonBlankText,
          probe: z.boolean().optional(),
          secrets: z.record(z.string(), z.string()).optional(),
        }),
      ),
      async (c) => {
        requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        const parsedPreview = parseMcpPaste(body.input);
        let isLoopbackHost = false;
        if (parsedPreview.primary.kind === 'http' && parsedPreview.primary.url) {
          const host = new URL(parsedPreview.primary.url).hostname
            .replace(/^\[|\]$/g, '')
            .toLowerCase();
          isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
        }
        return c.json(
          await parseAndProbeMcpPaste(body.input, {
            ...(body.probe !== undefined ? { probe: body.probe } : {}),
            ...(body.secrets !== undefined ? { secrets: body.secrets } : {}),
            probeOptions: {
              fetchImpl: ctx.mcpFetch ?? (isLoopbackHost ? globalThis.fetch : publicOAuthFetch),
            },
          }),
        );
      },
    )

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

    .post('/api/teams/:id/mcp-connectors/composio/:cid/complete', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await completeComposioApp(composioDeps(), teamId, c.req.param('cid')));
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

    .post(
      '/api/teams/:id/mcp-connectors/local/import',
      zodJson(importLocalMcpBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const id = importLocalMcp(mcpDeps(), teamId, c.req.valid('json').key);
        refreshConnectorIcons();
        return c.json(toConnectorRecord(mcpDeps(), connectorRow(mcpDeps(), teamId, id)), 201);
      },
    )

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
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/start', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startMcpConnectorOAuthBodySchema, await jsonBody(c), 'body');
      return c.json(
        await startMcpOAuthRelay(oauthDeps(), {
          teamId,
          callerKey: relayCallerKeyOf(ctx, c),
          body,
        }),
      );
    });

  const relayAndGithub = new Hono()
    .get('/api/teams/:id/mcp-connectors/oauth/relay/:flowId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        getMcpOAuthRelayStatus(oauthDeps(), {
          teamId,
          callerKey: relayCallerKeyOf(ctx, c),
          flowId: c.req.param('flowId'),
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/complete', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(mcpOAuthRelayCompleteBodySchema, await jsonBody(c), 'body');
      return c.json(
        await completeMcpOAuthRelay(oauthDeps(), {
          teamId,
          callerKey: relayCallerKeyOf(ctx, c),
          flowId: body.flowId,
          query: body.query,
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/cancel', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(mcpOAuthRelayCancelBodySchema, await jsonBody(c), 'body');
      cancelMcpOAuthRelay(oauthDeps(), {
        teamId,
        callerKey: relayCallerKeyOf(ctx, c),
        flowId: body.flowId,
      });
      return c.body(null, 204);
    })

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
    })

    .post('/api/teams/:id/mcp-connectors/:cid/github/installations', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        installed: await githubConnectorInstalled(mcpDeps(), teamId, c.req.param('cid')),
      });
    })

    .post('/api/teams/:id/mcp-connectors/:cid/check', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await checkMcpConnector(mcpDeps(), teamId, c.req.param('cid')));
    });

  return new Hono().route('/', core).route('/', relayAndGithub);
}
