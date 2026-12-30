import { BUILD_FAILURE_ROW_KIND, failureReasonKey, systemRowOf } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { message } from '../../db/schema.js';
import type { BuildDeps } from './build-core.js';

export function hasFailureRow(deps: BuildDeps, buildId: string, reason: string): boolean {
  return deps.db
    .select({ content: message.content })
    .from(message)
    .where(eq(message.conversationId, buildId))
    .all()
    .some((row) => {
      const parsed = systemRowOf(row.content);
      return (
        parsed?.kind === BUILD_FAILURE_ROW_KIND &&
        failureReasonKey(parsed.reason) === failureReasonKey(reason)
      );
    });
}
