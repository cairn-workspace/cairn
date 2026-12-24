import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

export const OAR_USAGE_CUTOVER_MS = Date.UTC(2026, 11, 9);

export function rebaseOarInputToUncached(db: Db): void {
  db.transaction((tx) => {
    tx.run(sql`
      UPDATE token_usage SET
        costInput = CASE WHEN costInput IS NOT NULL AND input > 0
          THEN costInput * max(0, input - cacheRead - cacheWrite) / input ELSE costInput END,
        costTotal = CASE WHEN costTotal IS NOT NULL AND costInput IS NOT NULL AND input > 0
          THEN costTotal - costInput + costInput * max(0, input - cacheRead - cacheWrite) / input
          ELSE costTotal END,
        input = max(0, input - cacheRead - cacheWrite)
      WHERE buildId IN (SELECT id FROM session WHERE kind = 'worker')
    `);
    tx.run(sql`
      UPDATE token_usage SET
        costInput = CASE WHEN costInput IS NOT NULL AND input > 0
          THEN costInput * max(0, input - d.cached) / input ELSE costInput END,
        costTotal = CASE WHEN costTotal IS NOT NULL AND costInput IS NOT NULL AND input > 0
          THEN costTotal - costInput + costInput * max(0, input - d.cached) / input
          ELSE costTotal END,
        input = max(0, input - d.cached)
      FROM (
        SELECT threadId, model, accountId, sum(min(input, cacheRead + cacheWrite)) AS cached
        FROM chief_turn_usage WHERE firstReportAt >= ${OAR_USAGE_CUTOVER_MS}
        GROUP BY threadId, model, accountId
      ) d
      WHERE token_usage.buildId = d.threadId AND token_usage.model = d.model AND token_usage.accountId = d.accountId
    `);
    tx.run(sql`
      UPDATE chief_turn_usage SET input = max(0, input - cacheRead - cacheWrite)
      WHERE firstReportAt >= ${OAR_USAGE_CUTOVER_MS}
    `);
  });
}
