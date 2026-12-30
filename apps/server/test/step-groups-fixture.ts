import type { Db } from '../src/db/client.js';

// The legacy `step` table and every `step_*` side table were dropped by
// 0310_retire_step_tables.sql. There is no table left to materialize these fixtures into, so the
// helpers below keep the original call shape for their remaining callers but no longer read or
// write the retired tables.
export type StepFixtureInsert = Record<string, unknown>;

/** Test-only no-op retained while callers finish migrating off the dropped step tables. */
export function insertStepFixture(_db: Db, _row: StepFixtureInsert): void {}

/** Returns undefined because the retired step tables can no longer hold a row. */
export function readStepFixture(_db: Pick<Db, 'select'>, _id: string): undefined {
  return undefined;
}
