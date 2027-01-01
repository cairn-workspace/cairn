export interface GithubPermissionCheckResult {
  readonly missingPermissions: string[];
  readonly checkFailed?: true;
  readonly updatePermissionsUrl?: string;
}

interface CacheEntry {
  readonly token: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly result: GithubPermissionCheckResult;
}

const permissionsCacheByDb = new WeakMap<object, Map<string, CacheEntry>>();
let cacheEpoch = 0;

export function getCachedGithubAppPermissions(
  db: object,
  teamId: string,
  token: string,
  nowMs: number,
): GithubPermissionCheckResult | undefined {
  const byTeam = permissionsCacheByDb.get(db);
  const cached = byTeam?.get(teamId);
  if (
    cached !== undefined &&
    cached.epoch === cacheEpoch &&
    cached.token === token &&
    cached.expiresAt > nowMs
  ) {
    return cached.result;
  }
  return undefined;
}

export function setCachedGithubAppPermissions(
  db: object,
  teamId: string,
  token: string,
  expiresAt: number,
  result: GithubPermissionCheckResult,
): void {
  let byTeam = permissionsCacheByDb.get(db);
  if (byTeam === undefined) {
    byTeam = new Map<string, CacheEntry>();
    permissionsCacheByDb.set(db, byTeam);
  }
  byTeam.set(teamId, { token, epoch: cacheEpoch, expiresAt, result });
}

export function clearGithubAppPermissionsCache(teamId?: string, db?: object): void {
  if (teamId !== undefined && db !== undefined) {
    permissionsCacheByDb.get(db)?.delete(teamId);
    return;
  }
  cacheEpoch += 1;
}
