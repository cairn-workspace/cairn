import type { build } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { mergingBuildsOf } from '../../state/builds/merging-builds.js';
import type { BuildDeps } from './build-core.js';
import { retryIsParked } from './retry-policy.js';

export { mergingBuildsOf };

type BuildRow = typeof build.$inferSelect;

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
