import { GITHUB_HTTP_TIMEOUT_MS } from '@cairn/shared';
import { HttpError } from '../lib/errors.js';
import { type FetchLike, isGithubAppUserToken } from '../lib/github.js';
import { githubApiBaseUrl } from '../lib/github-api-base.js';
import {
  type GithubPermissionCheckResult,
  getCachedGithubAppPermissions,
  setCachedGithubAppPermissions,
} from './github-app-permissions-cache.js';
import {
  findMissingAppPermissions,
  findMissingRequestedPermissions,
  githubAppUpdatePermissionsUrl,
} from './github-app-token.js';
import {
  type GithubTokenDeps,
  refreshingGithubFetch,
  teamGithubToken,
} from './github-connection.js';

export type { GithubPermissionCheckResult };

const PERMISSIONS_CACHE_TTL_MS = 60_000;

interface RawInstallation {
  id?: unknown;
  app_slug?: unknown;
  target_type?: unknown;
  account?: { login?: unknown } | null;
  permissions?: unknown;
}

function evaluateInstallations(
  installations: readonly RawInstallation[],
  app: Readonly<{ slug: string }> | null,
): GithubPermissionCheckResult {
  const relevant =
    app === null
      ? installations
      : installations.filter(
          (inst) =>
            typeof inst.app_slug !== 'string' ||
            inst.app_slug.toLowerCase() === app.slug.toLowerCase(),
        );
  const missingSet = new Set<string>();
  let updatePermissionsUrl: string | undefined;

  for (const inst of relevant) {
    const granted =
      typeof inst.permissions === 'object' &&
      inst.permissions !== null &&
      !Array.isArray(inst.permissions)
        ? (inst.permissions as Readonly<Record<string, unknown>>)
        : null;
    const isOrganization = inst.target_type === 'Organization';
    const missing = findMissingAppPermissions(granted, { isOrganization });
    for (const perm of missing) missingSet.add(perm);
    if (missing.length > 0 && updatePermissionsUrl === undefined) {
      const candidate = githubAppUpdatePermissionsUrl(
        {
          id: typeof inst.id === 'number' ? inst.id : null,
          targetType: typeof inst.target_type === 'string' ? inst.target_type : null,
          accountLogin: typeof inst.account?.login === 'string' ? inst.account.login : null,
        },
        app,
      );
      if (candidate !== null) updatePermissionsUrl = candidate;
    }
  }

  const missingPermissions = [...missingSet].sort();
  if (missingPermissions.length === 0) return { missingPermissions: [] };
  if (updatePermissionsUrl === undefined) {
    const fallback = githubAppUpdatePermissionsUrl(null, app);
    if (fallback !== null) updatePermissionsUrl = fallback;
  }
  return {
    missingPermissions,
    ...(updatePermissionsUrl !== undefined ? { updatePermissionsUrl } : {}),
  };
}

export async function checkGithubInstallationPermissions(
  deps: GithubTokenDeps & {
    readonly app?: Readonly<{ slug: string }> | null;
    readonly now?: () => number;
  },
  teamId: string,
  options?: { readonly force?: boolean },
): Promise<GithubPermissionCheckResult> {
  const access = await teamGithubToken(deps, teamId);
  if (!('token' in access) || !isGithubAppUserToken(access.token)) {
    return { missingPermissions: [] };
  }
  const now = deps.now ?? Date.now;
  if (!options?.force) {
    const cached = getCachedGithubAppPermissions(deps.db, teamId, access.token, now());
    if (cached !== undefined) {
      return cached;
    }
  }

  const baseFetch: FetchLike = deps.githubBaseFetch ?? deps.githubFetch ?? fetch;
  const fetchImpl = refreshingGithubFetch(deps, baseFetch, teamId);
  try {
    const response = await fetchImpl(`${githubApiBaseUrl()}/user/installations?per_page=100`, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${access.token}`,
        'user-agent': 'cairn',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(GITHUB_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) return { missingPermissions: [] };
    const payload = (await response.json()) as { installations?: unknown } | null;
    const installations = Array.isArray(payload?.installations)
      ? (payload.installations as RawInstallation[])
      : [];
    const result = evaluateInstallations(installations, deps.app ?? null);
    setCachedGithubAppPermissions(
      deps.db,
      teamId,
      access.token,
      now() + PERMISSIONS_CACHE_TTL_MS,
      result,
    );
    return result;
  } catch {
    return { missingPermissions: [] };
  }
}

export type GithubPermissionVerifyOutcome =
  | {
      readonly ok: true;
      readonly missingPermissions: string[];
      readonly updatePermissionsUrl?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'not_connected' | 'request_failed';
      readonly status?: number;
    };

export async function verifyGithubInstallationPermissions(
  deps: GithubTokenDeps & {
    readonly app?: Readonly<{ slug: string }> | null;
    readonly now?: () => number;
  },
  teamId: string,
  requestedPermissions?: readonly string[],
  installationId?: number,
): Promise<GithubPermissionVerifyOutcome> {
  const access = await teamGithubToken(deps, teamId);
  if (!('token' in access)) return { ok: false, reason: 'not_connected' };
  if (!isGithubAppUserToken(access.token)) return { ok: true, missingPermissions: [] };
  const now = deps.now ?? Date.now;
  const baseFetch: FetchLike = deps.githubBaseFetch ?? deps.githubFetch ?? fetch;
  const fetchImpl = refreshingGithubFetch(deps, baseFetch, teamId);
  try {
    const response = await fetchImpl(`${githubApiBaseUrl()}/user/installations?per_page=100`, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${access.token}`,
        'user-agent': 'cairn',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(GITHUB_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, reason: 'request_failed', status: response.status };
    const payload = (await response.json()) as { installations?: unknown } | null;
    const installations = Array.isArray(payload?.installations)
      ? (payload.installations as RawInstallation[])
      : [];
    const app = deps.app ?? null;
    const evaluated = evaluateInstallations(installations, app);
    setCachedGithubAppPermissions(
      deps.db,
      teamId,
      access.token,
      now() + PERMISSIONS_CACHE_TTL_MS,
      evaluated,
    );
    const ofApp =
      app === null
        ? installations
        : installations.filter(
            (inst) =>
              typeof inst.app_slug !== 'string' ||
              inst.app_slug.toLowerCase() === app.slug.toLowerCase(),
          );
    const asked = ofApp.filter((inst) => inst.id === installationId);
    const relevant = asked.length > 0 ? asked : ofApp;
    const requested = requestedPermissions?.filter((item) => item.trim().length > 0) ?? [];
    if (relevant.length === 0) {
      const fallbackMissing =
        requested.length > 0
          ? [...new Set(requested)].sort()
          : findMissingAppPermissions(null, { isOrganization: false });
      return {
        ok: true,
        missingPermissions: fallbackMissing,
        ...(evaluated.updatePermissionsUrl !== undefined
          ? { updatePermissionsUrl: evaluated.updatePermissionsUrl }
          : {}),
      };
    }
    if (requested.length === 0) return { ok: true, ...evaluated };
    const missingSet = new Set<string>();
    for (const inst of relevant) {
      const granted =
        typeof inst.permissions === 'object' &&
        inst.permissions !== null &&
        !Array.isArray(inst.permissions)
          ? (inst.permissions as Readonly<Record<string, unknown>>)
          : null;
      for (const perm of findMissingRequestedPermissions(granted, requested)) missingSet.add(perm);
    }
    return {
      ok: true,
      missingPermissions: [...missingSet].sort(),
      ...(evaluated.updatePermissionsUrl !== undefined
        ? { updatePermissionsUrl: evaluated.updatePermissionsUrl }
        : {}),
    };
  } catch {
    return { ok: false, reason: 'request_failed' };
  }
}

export function isGithubForbiddenError(err: unknown): boolean {
  if (!(err instanceof HttpError)) return false;
  return err.status === 403 || /^github api 403\b/i.test(err.message);
}

export async function github403PermissionFields(
  deps: GithubTokenDeps & { readonly app?: Readonly<{ slug: string }> | null },
  teamId: string,
  fallbackPermissions?: readonly string[],
): Promise<{
  readonly missingPermissions?: readonly string[];
  readonly updatePermissionsUrl?: string;
}> {
  const checked = await checkGithubInstallationPermissions(deps, teamId, { force: true });
  const missingPermissions =
    checked.missingPermissions.length > 0
      ? checked.missingPermissions
      : fallbackPermissions !== undefined && fallbackPermissions.length > 0
        ? [...fallbackPermissions]
        : undefined;
  const updatePermissionsUrl =
    checked.updatePermissionsUrl ??
    githubAppUpdatePermissionsUrl(null, deps.app ?? null) ??
    undefined;
  return {
    ...(missingPermissions !== undefined ? { missingPermissions } : {}),
    ...(updatePermissionsUrl !== undefined ? { updatePermissionsUrl } : {}),
  };
}
