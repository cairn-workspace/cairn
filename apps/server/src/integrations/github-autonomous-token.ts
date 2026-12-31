import type { FetchLike } from '../lib/fetch-type.js';
import type { AppToken, AppTokenReason, AutonomousToken, UserToken } from '../lib/github-token.js';
import { unattributed } from '../lib/github-token.js';
import { type AppTokenPolicy, appTokenOrNull } from './github-app-token.js';

export { githubAppUpdatePermissionsUrl } from './github-app-token.js';

import {
  type GithubTokenDeps,
  type GithubTokenReason,
  teamUserToken,
  userTokenOrNull,
} from './github-connection.js';

export type GithubReadTokenAccess =
  { token: AppToken | UserToken; reason: null } | { token: null; reason: GithubTokenReason };

export interface GithubAppOnlyTokenDeps {
  readonly githubAppTokenSocket?: string | null | undefined;
  readonly githubFetch?: FetchLike | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

function appTokenDepsOf(
  deps: GithubAppOnlyTokenDeps,
  onReason?: (failure: { owner: string; repo: string; reason: AppTokenReason }) => void,
) {
  const fetchImpl = deps.fetchImpl ?? deps.githubFetch;
  return {
    config: {
      githubAppTokenSocket:
        deps.githubAppTokenSocket === undefined ? null : deps.githubAppTokenSocket,
    },
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    ...(onReason !== undefined ? { onReason } : {}),
  };
}

export function githubAppOnlyToken(
  deps: GithubAppOnlyTokenDeps,
  repo: { owner: string; repo: string },
  options?: {
    readonly force?: boolean;
    readonly minimumValidityMs?: number;
    readonly policy?: AppTokenPolicy;
    readonly onReason?: (reason: AppTokenReason) => void;
  },
): Promise<AppToken | null> {
  return appTokenOrNull(
    appTokenDepsOf(
      deps,
      options?.onReason ? ({ reason }) => options.onReason?.(reason) : undefined,
    ),
    repo,
    options?.force ?? false,
    options?.minimumValidityMs ?? 300_000,
    options?.policy ?? 'server-write',
  );
}

async function writeToken(
  deps: GithubTokenDeps,
  teamId: string,
  repo: { owner: string; repo: string },
  force: boolean,
  minimumValidityMs: number,
  options?: { forceUserRefresh?: boolean },
): Promise<AutonomousToken | null> {
  let reason: AppTokenReason = 'app-token-unavailable';
  const app = await githubAppOnlyToken(deps, repo, {
    force,
    minimumValidityMs,
    policy: 'server-write',
    onReason: (nextReason) => {
      reason = nextReason;
    },
  });
  if (app !== null) return app;
  const user = await userTokenOrNull(deps, teamId, {
    minimumValidityMs,
    ...(options?.forceUserRefresh === true ? { forceRefresh: true } : {}),
  });
  return user === null
    ? null
    : unattributed(user, reason, {
        ...repo,
        callSite: new Error().stack?.split('\n')[2]?.trim() ?? 'autonomousToken',
      });
}

export async function githubReadTokenAccess(
  deps: GithubTokenDeps,
  teamId: string,
  repo: { owner: string; repo: string },
  onAppReason?: (reason: AppTokenReason) => void,
): Promise<GithubReadTokenAccess> {
  const app = await githubAppOnlyToken(deps, repo, {
    force: false,
    minimumValidityMs: 300_000,
    policy: 'server-read',
    ...(onAppReason !== undefined ? { onReason: onAppReason } : {}),
  });
  if (app !== null) return { token: app, reason: null };
  const user = await teamUserToken(deps, teamId);
  return 'token' in user
    ? { token: user.token, reason: null }
    : { token: null, reason: user.reason };
}

export function autonomousToken(
  deps: GithubTokenDeps,
  teamId: string,
  repo: { owner: string; repo: string },
  force = false,
  minimumValidityMs = 300_000,
  options?: { forceUserRefresh?: boolean },
): Promise<AutonomousToken | null> {
  return writeToken(deps, teamId, repo, force, minimumValidityMs, options);
}

export async function githubReadToken(
  deps: GithubTokenDeps,
  teamId: string,
  repo: { owner: string; repo: string },
  onAppReason?: (reason: AppTokenReason) => void,
): Promise<AppToken | UserToken | null> {
  return (await githubReadTokenAccess(deps, teamId, repo, onAppReason)).token;
}
