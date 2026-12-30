import { lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { workerUsageMinute } from '../../db/schema.js';
import type { TokenCounts } from './token-usage-cost.js';

const MINUTE_MS = 60_000;
export const WORKER_USAGE_RETENTION_MS = 24 * 60 * MINUTE_MS;

export function recordWorkerUsageMinute(
  db: Db,
  input: {
    sessionId: string;
    model: string;
    accountId: string;
    at: number;
    tokens: TokenCounts;
    now: number;
  },
): void {
  if (input.accountId === '') return;
  const oldest = input.now - WORKER_USAGE_RETENTION_MS;
  if (input.at < oldest) return;
  const { input: tokensIn, output, cacheRead, cacheWrite } = input.tokens;
  db.insert(workerUsageMinute)
    .values({
      sessionId: input.sessionId,
      model: input.model,
      accountId: input.accountId,
      minuteAt: Math.floor(input.at / MINUTE_MS) * MINUTE_MS,
      input: tokensIn,
      output,
      cacheRead,
      cacheWrite,
    })
    .onConflictDoUpdate({
      target: [
        workerUsageMinute.sessionId,
        workerUsageMinute.model,
        workerUsageMinute.accountId,
        workerUsageMinute.minuteAt,
      ],
      set: {
        input: sql`${workerUsageMinute.input} + ${tokensIn}`,
        output: sql`${workerUsageMinute.output} + ${output}`,
        cacheRead: sql`${workerUsageMinute.cacheRead} + ${cacheRead}`,
        cacheWrite: sql`${workerUsageMinute.cacheWrite} + ${cacheWrite}`,
      },
    })
    .run();
  db.delete(workerUsageMinute).where(lt(workerUsageMinute.minuteAt, oldest)).run();
}
