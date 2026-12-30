import { eq } from 'drizzle-orm';
import { build } from '../../db/schema.js';
import type { BuildDeps } from './build-core.js';

export function settleAfterStopPhase(deps: BuildDeps, buildId: string, land?: () => void): void {
  deps.db.transaction(() => {
    deps.db.update(build).set({ afterStopPhase: null }).where(eq(build.id, buildId)).run();
    land?.();
  });
}
