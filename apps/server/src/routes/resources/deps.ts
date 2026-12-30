import type { ComposioConnectorDeps } from '../../services/integrations/composio-connectors.js';
import type { GithubConnectionDeviceDeps } from '../../services/integrations/github-connection-device.js';
import { refreshMcpIcons } from '../../services/integrations/mcp-icons.js';
import {
  githubAppOfDeps,
  type McpConnectorDeps,
  publicOAuthFetch,
} from '../../services/integrations/mcp-servers.js';
import type { OAuthDeps } from '../../services/providers/oauth.js';
import type { AppContext } from '../../system/context.js';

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
