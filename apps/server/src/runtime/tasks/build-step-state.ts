import type { Db } from '../../db/client.js';
import type { build } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { BuildDeps } from './build-core.js';
import { retryIsParked } from './retry-policy.js';

type BuildRow = typeof build.$inferSelect;

const mergingBuildsByDb = new WeakMap<Db, Set<string>>();

export function mergingBuildsOf(db: Db): Set<string> {
  let set = mergingBuildsByDb.get(db);
  if (set === undefined) {
    set = new Set<string>();
    mergingBuildsByDb.set(db, set);
  }
  return set;
}

export function hasActiveStep(deps: BuildDeps, buildId: string): boolean {
  // The step table is gone, so no step row can be active. The in-memory merge
  // registry is the only live activity the server still tracks per build.
  return mergingBuildsOf(deps.db).has(buildId);
}

export function assertParkedBuildIdle(deps: BuildDeps, row: BuildRow): void {
  if (
    (row.retryParkReason != null || retryIsParked(row.errorMessage ?? '', row.failureCode)) &&
    hasActiveStep(deps, row.id)
  )
    throw new HttpError(
      409,
      `${row.errorMessage} Wait for active steps to finish before retrying.`,
    );
}
