import type { OAuthDeps } from '../../accounts/providers/oauth.js';
import type { ComposioConnectorDeps } from '../../integrations/composio-connectors.js';
import type { GithubConnectionDeviceDeps } from '../../integrations/github-connection-device.js';
import { refreshMcpIcons } from '../../integrations/mcp-icons.js';
import {
  githubAppOfDeps,
  type McpConnectorDeps,
  publicOAuthFetch,
} from '../../integrations/mcp-servers.js';
import type { AppContext } from '../../system/context.js';
import { githubAppOf } from '../helpers.js';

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

export function githubPermissionDepsOf(ctx: AppContext) {
  return {
    ...githubAppOf(ctx),
    db: ctx.db,
    box: ctx.secretBox,
    githubFetch: ctx.githubFetch,
    githubBaseFetch: ctx.githubBaseFetch,
    oauthClient: ctx.oauthClient,
    app: githubAppOfDeps(ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp }),
  };
}

export function refreshConnectorIconsOf(ctx: AppContext): void {
  void refreshMcpIcons({ db: ctx.db, fetch: ctx.mcpIconFetch ?? publicOAuthFetch });
}
