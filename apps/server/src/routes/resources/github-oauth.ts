import { githubReposResponseSchema, registerSecretValue } from '@cairn/shared';
import { Hono } from 'hono';
import {
  abortOAuthCallback,
  completeOAuthCallback,
  OAuthFlowError,
  startGithubConnectionAuthorize,
} from '../../accounts/providers/oauth.js';
import {
  checkGithubInstallationPermissions,
  github403PermissionFields,
  isGithubForbiddenError,
} from '../../integrations/github-app-permissions.js';
import {
  deleteGithubConnection,
  readGithubConnectionStatus,
  refreshingGithubFetch,
  teamGithubToken,
} from '../../integrations/github-connection.js';
import {
  cancelGithubConnectionDevice,
  githubConnectionInstallUrl,
  pollGithubConnectionDevice,
  startGithubConnectionDevice,
} from '../../integrations/github-connection-device.js';
import { adoptGithubProfile } from '../../integrations/github-profile.js';
import { githubAppOfDeps } from '../../integrations/mcp-servers.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound } from '../../lib/errors.js';
import {
  type GithubUserRepo,
  githubAppUserRepos,
  githubUserRepos,
  isGithubAppUserToken,
} from '../../lib/github.js';
import {
  formatOAuthProviderDetail,
  type OAuthCallbackPageInput,
  oauthCallbackHeaders,
  renderOAuthCallbackHtml,
} from '../../lib/oauth-callback-page.js';
import type { AppContext } from '../../system/context.js';
import { githubAppOf, requestOrigin, requireTeam } from '../helpers.js';
import { connectionDeviceDepsOf, oauthDepsOf } from './deps.js';

export function createGithubOAuthResourceRoutes(ctx: AppContext) {
  const oauthDeps = () => oauthDepsOf(ctx);
  const connectionDeviceDeps = () => connectionDeviceDepsOf(ctx);

  return new Hono()
    .get('/api/oauth/callback', async (c) => {
      const code = c.req.query('code');
      if (code !== undefined && code !== '') registerSecretValue(code);
      const state = c.req.query('state') ?? '';
      const completionPage = (input: OAuthCallbackPageInput, teamId?: string) => {
        if (teamId !== undefined && teamId !== '') {
          const detail =
            input.status === 'error'
              ? formatOAuthProviderDetail(input.providerError, input.providerErrorDescription)
              : null;
          ctx.hub.publish(teamId, () => ({
            type: 'oauth_callback',
            status: input.status,
            kind: input.kind ?? 'providers',
            ...(input.status === 'connected' &&
            input.connectorId !== undefined &&
            input.connectorId !== ''
              ? { connectorId: input.connectorId }
              : {}),
            ...(input.status === 'error' && input.reason !== undefined
              ? { reason: input.reason }
              : {}),
            ...(input.status === 'error' && detail !== null ? { detail } : {}),
          }));
        }
        const status = input.status === 'connected' ? 200 : 400;
        return c.html(renderOAuthCallbackHtml(input), status, oauthCallbackHeaders(input));
      };
      const badStateLanding = (err: OAuthFlowError) =>
        completionPage({ status: 'error', kind: err.kind, reason: 'state' }, err.teamId);
      if (c.req.query('error') !== undefined || code === undefined || code === '') {
        try {
          const { kind, teamId } = abortOAuthCallback(oauthDeps(), state);
          return completionPage(
            {
              status: 'error',
              kind,
              reason: 'denied',
              providerError: c.req.query('error'),
              providerErrorDescription: c.req.query('error_description'),
            },
            teamId,
          );
        } catch (err) {
          if (err instanceof OAuthFlowError && err.reason === 'bad-state') {
            return badStateLanding(err);
          }
          throw err;
        }
      }
      try {
        const outcome = await completeOAuthCallback(oauthDeps(), {
          code,
          state,
          iss: c.req.query('iss'),
          createdBy: ctx.user.id,
        });
        if (outcome.kind === 'github-connection') adoptGithubProfile(ctx, outcome.teamId);
        return completionPage(
          {
            status: 'connected',
            kind: outcome.kind,
            ...(outcome.kind === 'mcp-connector' ? { connectorId: outcome.connectorId } : {}),
          },
          outcome.teamId,
        );
      } catch (err) {
        if (err instanceof OAuthFlowError) {
          if (err.reason === 'exchange-failed' && err.origin !== undefined) {
            return completionPage(
              { status: 'error', kind: err.kind, reason: 'exchange' },
              err.teamId,
            );
          }
          if (err.reason === 'conflict' && err.origin !== undefined) {
            return completionPage(
              { status: 'error', kind: err.kind, reason: 'conflict' },
              err.teamId,
            );
          }
          if (err.reason === 'bad-state') return badStateLanding(err);
        }
        throw err;
      }
    })

    .post('/api/teams/:id/github/oauth/authorize', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const origin = c.req.header('origin') ?? requestOrigin(c);
      try {
        const { authorizationUrl } = startGithubConnectionAuthorize(oauthDeps(), {
          teamId,
          origin,
        });
        return c.json({ authorizationUrl });
      } catch (err) {
        if (err instanceof OAuthFlowError && err.reason === 'not-configured') {
          throw new HttpError(400, err.message);
        }
        throw err;
      }
    })

    .get('/api/teams/:id/github/connection', conditionalGet(), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const status = readGithubConnectionStatus({ db: ctx.db, box: ctx.secretBox }, teamId);
      if (!status.connected) return c.json(status);
      const refreshQuery = c.req.query('refresh');
      const forceRefresh = refreshQuery === '1' || refreshQuery === 'true';
      const app = githubAppOfDeps(
        ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp },
      );
      const perms = await checkGithubInstallationPermissions(
        {
          ...githubAppOf(ctx),
          db: ctx.db,
          box: ctx.secretBox,
          githubFetch: ctx.githubFetch,
          githubBaseFetch: ctx.githubBaseFetch,
          oauthClient: ctx.oauthClient,
          app,
        },
        teamId,
        forceRefresh ? { force: true } : undefined,
      );
      return c.json({
        ...status,
        ...(perms.missingPermissions.length > 0
          ? {
              missingPermissions: perms.missingPermissions,
              ...(perms.updatePermissionsUrl !== undefined
                ? { updatePermissionsUrl: perms.updatePermissionsUrl }
                : {}),
            }
          : {}),
      });
    })

    .delete('/api/teams/:id/github/connection', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      deleteGithubConnection({ db: ctx.db, box: ctx.secretBox }, teamId);
      return c.body(null, 204);
    })

    .post('/api/teams/:id/github/connection/device', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        await startGithubConnectionDevice(connectionDeviceDeps(), { teamId, userId: ctx.user.id }),
      );
    })

    .post('/api/teams/:id/github/connection/device/:attempt', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const result = await pollGithubConnectionDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      if (result.status === 'complete') adoptGithubProfile(ctx, teamId);
      return c.json(result);
    })

    .delete('/api/teams/:id/github/connection/device/:attempt', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      cancelGithubConnectionDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      return c.body(null, 204);
    })

    .get('/api/github/repos', async (c) => {
      const teamId = requireTeam(ctx, c.req.query('teamId') ?? ctx.team.id);
      const access = await teamGithubToken(
        {
          ...githubAppOf(ctx),
          db: ctx.db,
          box: ctx.secretBox,
          githubFetch: ctx.githubFetch,
          oauthClient: ctx.oauthClient,
        },
        teamId,
      );
      if (!('token' in access)) throw notFound('github connection');
      const fetchImpl = refreshingGithubFetch(
        {
          ...githubAppOf(ctx),
          db: ctx.db,
          box: ctx.secretBox,
          githubFetch: ctx.githubFetch,
          oauthClient: ctx.oauthClient,
        },
        ctx.githubBaseFetch ?? ctx.githubFetch ?? fetch,
        teamId,
      );
      let repos: GithubUserRepo[];
      let grantReposUrl: string | null = null;
      const app = githubAppOfDeps(
        ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp },
      );
      try {
        if (isGithubAppUserToken(access.token)) {
          const listed = await githubAppUserRepos(fetchImpl, access.token);
          repos = listed.repos;
          if (listed.installations === 0 || listed.selectionLimited) {
            grantReposUrl = githubConnectionInstallUrl(app);
          }
        } else {
          repos = await githubUserRepos(fetchImpl, access.token);
        }
      } catch (err) {
        if (isGithubForbiddenError(err)) {
          const fields = await github403PermissionFields(
            {
              ...githubAppOf(ctx),
              db: ctx.db,
              box: ctx.secretBox,
              githubFetch: ctx.githubFetch,
              githubBaseFetch: ctx.githubBaseFetch,
              oauthClient: ctx.oauthClient,
              app,
            },
            teamId,
          );
          throw new HttpError(
            403,
            err instanceof Error ? err.message : 'GitHub permission denied',
            'github-app-missing-permissions',
            fields,
          );
        }
        throw err;
      }
      const q = c.req.query('q')?.trim().toLowerCase() ?? '';
      const hits = q === '' ? repos : repos.filter((r) => r.fullName.toLowerCase().includes(q));
      return c.json(
        githubReposResponseSchema.parse({
          repos: hits.map((r) => ({
            id: r.id,
            owner: r.owner,
            name: r.name,
            full_name: r.fullName,
            private: r.isPrivate,
          })),
          ...(grantReposUrl !== null ? { grantReposUrl } : {}),
        }),
      );
    });
}
