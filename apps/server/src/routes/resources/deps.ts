import type { Context } from 'hono';
import type { AppContext } from '../../context.js';
import { sha256Hex } from '../../lib/crypto.js';
import { pairedDeviceIdOf } from '../../lib/token-auth.js';
import type { ComposioConnectorDeps } from '../../services/integrations/composio-connectors.js';
import type { GithubConnectionDeviceDeps } from '../../services/integrations/github-connection-device.js';
import { refreshMcpIcons } from '../../services/integrations/mcp-icons.js';
import {
  githubAppOfDeps,
  type McpConnectorDeps,
  publicOAuthFetch,
} from '../../services/integrations/mcp-servers.js';
import { AUTH_COOKIE } from '../../services/machines/browser-session.js';
import type { OAuthDeps } from '../../services/providers/oauth.js';

export function mcpDepsOf(ctx: AppContext): McpConnectorDeps {
  return {
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthFetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthState: ctx.mcpOAuthState,
    githubFetch: ctx.githubFetch,
    oauthClient: ctx.oauthClient,
    ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
    ...(ctx.mcpDnsLookupFn !== undefined ? { dnsLookupFn: ctx.mcpDnsLookupFn } : {}),
  };
}

export function composioDepsOf(ctx: AppContext): ComposioConnectorDeps {
  return {
    composio: {
      db: ctx.db,
      box: ctx.secretBox,
      fetch: ctx.composioFetch ?? ctx.mcpFetch ?? globalThis.fetch,
    },
    mcp: mcpDepsOf(ctx),
  };
}

export function oauthDepsOf(ctx: AppContext): OAuthDeps {
  return {
    db: ctx.db,
    box: ctx.secretBox,
    states: ctx.oauthStates,
    ...(ctx.mcpOAuthRelayFlows !== undefined ? { relayFlows: ctx.mcpOAuthRelayFlows } : {}),
    ...(ctx.remote !== undefined
      ? {
          relayLoopback: {
            listenHost: ctx.remote.listenHost,
            listenPort: ctx.remote.listenPort,
          },
        }
      : {}),
    ...(ctx.oauthRelayFetch !== undefined ? { oauthRelayFetch: ctx.oauthRelayFetch } : {}),
    fetch: ctx.oauthFetch ?? globalThis.fetch,
    client: ctx.oauthClient,
    mcp: mcpDepsOf(ctx),
  };
}

export function connectionDeviceDepsOf(ctx: AppContext): GithubConnectionDeviceDeps {
  return {
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.githubFetch ?? globalThis.fetch,
    app: githubAppOfDeps(ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp }),
    attempts: ctx.githubConnectionDeviceStates,
  };
}

export function refreshConnectorIconsOf(ctx: AppContext): void {
  void refreshMcpIcons({ db: ctx.db, fetch: ctx.mcpIconFetch ?? publicOAuthFetch });
}

export function relayCallerKeyOf(ctx: AppContext, c: Context): string {
  const deviceId = pairedDeviceIdOf(c);
  if (deviceId !== null) return `device:${deviceId}`;
  const auth = c.req.header('authorization');
  if (auth !== undefined && auth !== '') return `auth:${sha256Hex(auth)}`;
  const cookieHeader = c.req.header('cookie') ?? '';
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === AUTH_COOKIE && rest.length > 0) {
      return `session:${sha256Hex(rest.join('='))}`;
    }
  }
  return `caller:${ctx.user.id}:${c.get('callerAuth')?.via ?? 'local'}`;
}
