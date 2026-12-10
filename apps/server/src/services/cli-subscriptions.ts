import type {
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  SubscriptionCheck,
  UpstreamModelsResult,
} from '@cairn/shared';
import { extractJwtAccountName } from '@cairn/shared';
import { and, desc, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../db/client.js';
import type {
  antigravitySubscription,
  claudeSubscription,
  devinSubscription,
} from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { timedCheck } from './subscription-check.js';
import {
  assertLabelHidesToken,
  claimRateWindow,
  type QuotaProbeEntry,
  refuseWhileRunning,
  runCachedQuotaProbe,
} from './subscription-helpers.js';
import { modelTurnFailure } from './subscription-model-turn.js';
import { type SubscriptionUsage, subscriptionUsageStats } from './subscription-usage.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export type DbSelect = Pick<Db, 'select'>;
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface CliSubscriptionRow {
  id: string;
  teamId: string;
  label: string;
  expiresAt: number | null;
  enabledAt: number | null;
  lastCheck: SubscriptionCheck | null;
  createdAt: number;
}

// The legacy worker-step subscription table was dropped with the legacy
// worker-step surface. Callers that still carry a column keep compiling, but
// nothing reads it anymore.
export type StepSubscriptionColumn = SQLiteColumn;

export type CliSubscriptionTable =
  | typeof claudeSubscription
  | typeof devinSubscription
  | typeof antigravitySubscription;

export interface CliSubscriptionTableAdapter<TRow extends CliSubscriptionRow> {
  stepColumn?: StepSubscriptionColumn;
  selectRow: (db: DbSelect, teamId: string, id: string) => TRow | undefined;
  selectEnabled: (db: DbSelect, teamId: string) => TRow | undefined;
  selectActive: (db: DbSelect, teamId: string, at: number) => TRow | undefined;
  selectAll: (db: DbSelect, teamId: string) => TRow[];
  insertRow: (db: DbTx, row: TRow) => void;
  setEnabledAt: (db: DbTx, teamId: string, id: string, enabledAt: number | null) => void;
  expireEnabledBefore: (db: DbTx, teamId: string, now: number) => void;
  setLastCheck: (db: Pick<Db, 'update'>, id: string, check: SubscriptionCheck) => void;
  updateRow: (db: Pick<Db, 'update'>, teamId: string, id: string, changes: Partial<TRow>) => void;
  deleteRow: (db: DbTx, teamId: string, id: string) => boolean;
}

export function createTableAdapter<
  TRow extends CliSubscriptionRow,
  TTable extends CliSubscriptionTable,
>(table: TTable, stepColumn?: StepSubscriptionColumn): CliSubscriptionTableAdapter<TRow> {
  const cols = table as unknown as {
    id: SQLiteColumn;
    teamId: SQLiteColumn;
    expiresAt: SQLiteColumn;
    enabledAt: SQLiteColumn;
    createdAt: SQLiteColumn;
  };
  const selectFrom = (db: DbSelect) => db.select().from(table as typeof claudeSubscription);
  const updateOn = (db: Pick<Db, 'update'>) => db.update(table as typeof claudeSubscription);
  const deleteFrom = (db: DbTx) => db.delete(table as typeof claudeSubscription);
  return {
    stepColumn,
    selectRow: (db, teamId, id) =>
      selectFrom(db)
        .where(and(eq(cols.teamId, teamId), eq(cols.id, id)))
        .get() as TRow | undefined,
    selectEnabled: (db, teamId) =>
      selectFrom(db)
        .where(and(eq(cols.teamId, teamId), isNotNull(cols.enabledAt)))
        .get() as TRow | undefined,
    selectActive: (db, teamId, at) =>
      selectFrom(db)
        .where(
          and(
            eq(cols.teamId, teamId),
            isNotNull(cols.enabledAt),
            or(isNull(cols.expiresAt), gt(cols.expiresAt, at)),
          ),
        )
        .get() as TRow | undefined,
    selectAll: (db, teamId) =>
      selectFrom(db)
        .where(eq(cols.teamId, teamId))
        .orderBy(desc(cols.createdAt), desc(cols.id))
        .all() as TRow[],
    insertRow: (db, row) => {
      db.insert(table as typeof claudeSubscription)
        .values(row as unknown as typeof claudeSubscription.$inferInsert)
        .run();
    },
    setEnabledAt: (db, teamId, id, enabledAt) => {
      updateOn(db)
        .set({ enabledAt })
        .where(and(eq(cols.teamId, teamId), eq(cols.id, id)))
        .run();
    },
    expireEnabledBefore: (db, teamId, now) => {
      updateOn(db)
        .set({ enabledAt: null })
        .where(
          and(
            eq(cols.teamId, teamId),
            isNotNull(cols.enabledAt),
            isNotNull(cols.expiresAt),
            lte(cols.expiresAt, now),
          ),
        )
        .run();
    },
    setLastCheck: (db, id, check) => {
      updateOn(db).set({ lastCheck: check }).where(eq(cols.id, id)).run();
    },
    updateRow: (db, teamId, id, changes) => {
      updateOn(db)
        .set(changes as Record<string, unknown>)
        .where(and(eq(cols.teamId, teamId), eq(cols.id, id)))
        .run();
    },
    deleteRow: (db, teamId, id) =>
      deleteFrom(db)
        .where(and(eq(cols.teamId, teamId), eq(cols.id, id)))
        .run().changes > 0,
  };
}

export function expiresPatch(
  expiresAt: number | null | undefined,
  tokenChanged: boolean,
  defaultOnTokenChange: number | null,
): { expiresAt?: number | null } {
  if (expiresAt !== undefined) return { expiresAt };
  if (tokenChanged) return { expiresAt: defaultOnTokenChange };
  return {};
}

export function buildTokenPatchChanges<TModels>(opts: {
  box: SecretBox;
  label?: string | undefined;
  models?: TModels;
  token?: string | undefined;
  expiresAt?: number | null | undefined;
  defaultExpiresOnTokenChange: number | null;
  accountNameOnTokenChange?: ((token: string) => string | null) | undefined;
  clearQuotaOnTokenChange?: boolean;
}) {
  const tokenChanged = opts.token !== undefined;
  return {
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    ...(opts.models !== undefined ? { models: opts.models } : {}),
    ...(tokenChanged && opts.token !== undefined
      ? {
          tokenCipher: opts.box.seal(opts.token),
          accountName: opts.accountNameOnTokenChange
            ? opts.accountNameOnTokenChange(opts.token)
            : null,
          lastCheck: null,
          ...(opts.clearQuotaOnTokenChange ? { quotaWindows: null } : {}),
        }
      : {}),
    ...expiresPatch(opts.expiresAt, tokenChanged, opts.defaultExpiresOnTokenChange),
  };
}

export async function verifyTokenCredentials<TResult extends { ok: boolean; reason?: string }>(
  box: SecretBox,
  tokenCipher: string | null,
  verify: (token: string) => Promise<TResult>,
  onSuccess?: (token: string, result: TResult) => Promise<void> | void,
): Promise<TResult> {
  if (tokenCipher === null) return { ok: false, reason: 'failed' } as TResult;
  let token: string;
  try {
    token = box.open(tokenCipher);
  } catch {
    return { ok: false, reason: 'failed' } as TResult;
  }
  const outcome = await verify(token).catch(
    (): TResult => ({ ok: false, reason: 'failed' }) as TResult,
  );
  if (outcome.ok && onSuccess) await onSuccess(token, outcome);
  return outcome;
}

export async function fetchTokenUpstreamModels(
  box: SecretBox,
  tokenCipher: string | null,
  fetchModels: (
    token: string,
  ) => Promise<
    | { ok: true; models: { id: string; name: string }[] }
    | { ok: false; failure: ProviderFailure; httpStatus: number | null }
  >,
  onFailure: (failure: ProviderFailure, httpStatus: number | null) => UpstreamModelsResult,
): Promise<UpstreamModelsResult> {
  if (tokenCipher === null) return onFailure('auth', null);
  let token: string;
  try {
    token = box.open(tokenCipher);
  } catch {
    return onFailure('auth', null);
  }
  const listed = await fetchModels(token);
  if (!listed.ok) return onFailure(listed.failure, listed.httpStatus);
  if (listed.models.length === 0) return onFailure('no-model', null);
  return { status: 'ok', models: listed.models };
}

export interface EnableSubscriptionOptions<
  TRow extends CliSubscriptionRow,
  TVerify extends { ok: boolean; reason?: string },
> {
  verify: (row: TRow) => Promise<TVerify>;
  signal?: AbortSignal;
  onInvalidated?: (row: TRow) => void;
  conflictCheck?: (target: TRow, fresh: TRow) => boolean;
  onEnableInTx?: (
    tx: DbTx,
    teamId: string,
    fresh: TRow,
    verified: TVerify,
    enabledAt: number,
  ) => Partial<TRow> | undefined;
}

export interface VerifyConnectionOptions<
  TRow extends CliSubscriptionRow,
  TResult extends { ok: boolean; reason?: string },
> {
  windows?: WeakMap<Db, Map<string, number>>;
  command: string;
  via: 'api' | 'cli';
  run: (row: TRow) => Promise<TResult>;
  onInvalidated?: (row: TRow) => void;
  saveCheck?: (row: TRow, result: TResult, check: SubscriptionCheck) => void;
}

export class CliSubscriptionService<
  TRow extends CliSubscriptionRow,
  TRecord extends { id: string; enabled?: boolean },
> {
  readonly notFoundLabel: string;
  readonly toRecord: (row: TRow) => TRecord;
  readonly adapter: CliSubscriptionTableAdapter<TRow>;
  private readonly verificationWindows = new WeakMap<Db, Map<string, number>>();
  private readonly quotaProbes = new WeakMap<Db, Map<string, QuotaProbeEntry>>();

  constructor(options: {
    table: CliSubscriptionTable;
    stepColumn?: StepSubscriptionColumn;
    notFoundLabel: string;
    toRecord: (row: TRow) => TRecord;
  }) {
    this.notFoundLabel = options.notFoundLabel;
    this.toRecord = options.toRecord;
    this.adapter = createTableAdapter<TRow, CliSubscriptionTable>(
      options.table,
      options.stepColumn,
    );
  }

  row(db: DbSelect, teamId: string, id: string): TRow | undefined {
    return this.adapter.selectRow(db, teamId, id);
  }

  requireRow(db: DbSelect, teamId: string, id: string): TRow {
    const row = this.row(db, teamId, id);
    if (!row) throw notFound(this.notFoundLabel);
    return row;
  }

  enabledRow(db: DbSelect, teamId: string): TRow | undefined {
    return this.adapter.selectEnabled(db, teamId);
  }

  activeRow(db: DbSelect, teamId: string, at = nowMs()): TRow | undefined {
    return this.adapter.selectActive(db, teamId, at);
  }

  enabledId(db: DbSelect, teamId: string): string | null {
    return this.activeRow(db, teamId)?.id ?? null;
  }

  hasActive(db: DbSelect, teamId: string): boolean {
    return this.activeRow(db, teamId) !== undefined;
  }

  // The legacy worker-step and subscription tables were dropped with the
  // legacy worker-step surface, so no subscription can have a running step.
  runningStepCount(_db: DbSelect, _subscriptionId: string): number {
    return 0;
  }

  updateRow(db: Pick<Db, 'update'>, teamId: string, id: string, changes: Partial<TRow>): void {
    this.adapter.updateRow(db, teamId, id, changes);
  }

  clearQuotaProbeCache(db: Db, id: string): void {
    this.quotaProbes.get(db)?.delete(id);
  }

  listEntries<TExtra extends Record<string, unknown> = Record<string, never>>(
    db: DbSelect,
    teamId: string,
    mapExtras?: (row: TRow, now: number) => TExtra,
  ): (TRecord & {
    lastUsedAt: number | null;
    stepsLast24h: number | null;
    lastCheck: SubscriptionCheck | null;
  } & TExtra)[] {
    return this.list(db, teamId, (row, stats, now) => ({
      ...this.toRecord(row),
      lastUsedAt: stats?.lastUsedAt ?? null,
      stepsLast24h: stats?.stepsLast24h ?? null,
      lastCheck: row.lastCheck,
      ...(mapExtras ? mapExtras(row, now) : ({} as TExtra)),
    }));
  }

  createTokenSubscription(
    db: Db,
    box: SecretBox,
    teamId: string,
    body: { label: string; token: string; expiresAt?: number | null },
    defaults: Omit<
      TRow,
      | 'id'
      | 'teamId'
      | 'label'
      | 'accountName'
      | 'tokenCipher'
      | 'expiresAt'
      | 'enabledAt'
      | 'lastCheck'
      | 'createdAt'
    >,
  ): TRecord {
    assertLabelHidesToken(body.label, body.token);
    return this.create(
      db,
      teamId,
      (_tx, now) =>
        ({
          id: newRecordId(),
          teamId,
          label: body.label,
          accountName: extractJwtAccountName(body.token),
          tokenCipher: box.seal(body.token),
          expiresAt: body.expiresAt ?? null,
          enabledAt: null,
          lastCheck: null,
          createdAt: now,
          ...defaults,
        }) as unknown as TRow,
      { allowExpiredAutoEnable: true },
    );
  }

  async refreshQuota<TListEntry>(
    db: Db,
    teamId: string,
    options: {
      force?: boolean;
      refreshMs: number;
      isEligible?: (row: TRow, now: number) => boolean;
      isFresh: (row: TRow, now: number) => boolean;
      probe: (row: TRow) => Promise<void>;
      list: () => TListEntry[];
    },
  ): Promise<TListEntry[]> {
    const now = nowMs();
    const row = this.activeRow(db, teamId, now);
    if (
      row !== undefined &&
      (options.isEligible?.(row, now) ?? true) &&
      (options.force === true || !options.isFresh(row, now))
    ) {
      await runCachedQuotaProbe(
        this.quotaProbes,
        db,
        row.id,
        now,
        options.refreshMs,
        options.force === true,
        () => options.probe(row),
      );
    }
    return options.list();
  }

  openBoundToken(
    db: DbSelect,
    box: SecretBox,
    teamId: string,
    provider: string | null | undefined,
    expectedProvider: string,
    boundSubscriptionId: string | null | undefined,
    opts?: {
      missingBoundMessage?: string;
      missingRowMessage?: string;
      expiredMessage?: string;
      skipRow?: (row: TRow) => boolean;
    },
  ): string | undefined {
    if (provider !== expectedProvider) return undefined;
    if (!boundSubscriptionId) {
      if (opts?.missingBoundMessage) throw new HttpError(409, opts.missingBoundMessage);
      return undefined;
    }
    const row = this.row(db, teamId, boundSubscriptionId);
    if (row === undefined) {
      if (opts?.missingRowMessage) throw new HttpError(409, opts.missingRowMessage);
      return undefined;
    }
    if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
      if (opts?.expiredMessage) throw new HttpError(409, opts.expiredMessage);
      return undefined;
    }
    if (opts?.skipRow?.(row)) return undefined;
    const cipher = (row as TRow & { tokenCipher?: string | null }).tokenCipher;
    return cipher ? box.open(cipher) : undefined;
  }

  prepareModelTest(
    db: DbSelect,
    teamId: string,
    id: string,
  ): { ok: true; row: TRow } | { ok: false; result: ProviderTestResult } {
    const row = this.requireRow(db, teamId, id);
    if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
      return { ok: false, result: modelTurnFailure('auth') };
    }
    return { ok: true, row };
  }

  isFreshModelTestRow(
    db: DbSelect,
    teamId: string,
    id: string,
    expectedTokenCipher: string | null,
    extraCheck?: (fresh: TRow) => boolean,
  ): boolean {
    const fresh = this.row(db, teamId, id) as (TRow & { tokenCipher?: string | null }) | undefined;
    return (
      fresh !== undefined &&
      fresh.tokenCipher === expectedTokenCipher &&
      (fresh.expiresAt === null || fresh.expiresAt > nowMs()) &&
      (extraCheck === undefined || extraCheck(fresh))
    );
  }

  list<TEntry>(
    db: DbSelect,
    teamId: string,
    mapEntry: (row: TRow, usage: SubscriptionUsage | undefined, now: number) => TEntry,
  ): TEntry[] {
    const rows = this.adapter.selectAll(db, teamId);
    const now = nowMs();
    const usage = subscriptionUsageStats(
      db,
      this.adapter.stepColumn,
      rows.map((row) => row.id),
      now - DAY_MS,
    );
    return rows.map((row) => mapEntry(row, usage.get(row.id), now));
  }

  create(
    db: Db,
    teamId: string,
    buildRow: (tx: DbTx, now: number) => TRow,
    opts?: { allowExpiredAutoEnable?: boolean; guardExpiredSwitchWithRunning?: boolean },
  ): TRecord {
    const now = nowMs();
    const stored = db.transaction((tx) => {
      const current = this.enabledRow(tx, teamId);
      const row = buildRow(tx, now);
      const canEnable =
        opts?.allowExpiredAutoEnable === true || row.expiresAt === null || row.expiresAt > now;
      const currentExpired = current?.expiresAt != null && current.expiresAt <= now;
      const replaceExpired =
        canEnable &&
        currentExpired &&
        (!opts?.guardExpiredSwitchWithRunning || this.runningStepCount(tx, current.id) === 0);
      if (replaceExpired && current) {
        this.adapter.setEnabledAt(tx, teamId, current.id, null);
      }
      const shouldEnable = canEnable && (current === undefined || replaceExpired);
      const finalRow: TRow = { ...row, enabledAt: shouldEnable ? now : null };
      this.adapter.insertRow(tx, finalRow);
      return finalRow;
    });
    return this.toRecord(stored);
  }

  async enable<TVerify extends { ok: boolean; reason?: string }>(
    db: Db,
    teamId: string,
    id: string,
    options: EnableSubscriptionOptions<TRow, TVerify>,
  ): Promise<TRecord> {
    const target = this.requireRow(db, teamId, id);
    if (target.expiresAt !== null && target.expiresAt <= nowMs()) {
      options.onInvalidated?.(target);
      throw new HttpError(409, 'This token has expired.', undefined, { code: 'expired' });
    }
    if (target.enabledAt !== null) return this.toRecord(target);
    const enabledBefore = this.enabledRow(db, teamId)?.id ?? null;
    const verified = await options.verify(target);
    if (options.signal?.aborted || !verified.ok) {
      if (!verified.ok) options.onInvalidated?.(target);
      throw new HttpError(
        409,
        'The new account did not pass verification; the current account stays enabled.',
        verified.reason ?? 'failed',
        { code: 'precheck-failed' },
      );
    }
    const enabledAt = nowMs();
    try {
      return db.transaction((tx) => {
        const fresh = this.requireRow(tx, teamId, id);
        if (fresh.expiresAt !== null && fresh.expiresAt <= enabledAt) {
          throw new HttpError(409, 'This token has expired.', undefined, { code: 'expired' });
        }
        if (options.conflictCheck?.(target, fresh)) {
          throw new HttpError(409, 'This subscription changed; try again.', undefined, {
            code: 'conflict',
          });
        }
        if (fresh.enabledAt !== null) return this.toRecord(fresh);
        const current = this.enabledRow(tx, teamId);
        if ((current?.id ?? null) !== enabledBefore) {
          throw new HttpError(
            409,
            'The enabled account changed while verifying; try again.',
            undefined,
            { code: 'conflict' },
          );
        }
        if (current) {
          if (current.enabledAt !== null) {
            refuseWhileRunning(() => this.runningStepCount(tx, current.id), 'switch away from');
          }
          this.adapter.setEnabledAt(tx, teamId, current.id, null);
        }
        const extra = options.onEnableInTx?.(tx, teamId, fresh, verified, enabledAt);
        if (extra === undefined) {
          this.adapter.setEnabledAt(tx, teamId, id, enabledAt);
          return this.toRecord({ ...fresh, enabledAt });
        }
        return this.toRecord({ ...fresh, enabledAt, ...extra });
      });
    } catch (error) {
      if (error instanceof Error && /UNIQUE/i.test(error.message)) {
        throw new HttpError(409, 'The enabled account changed; try again.', undefined, {
          code: 'conflict',
        });
      }
      throw error;
    }
  }

  disable(db: Db, teamId: string, id: string): TRecord {
    return db.transaction((tx) => {
      const row = this.requireRow(tx, teamId, id);
      if (row.enabledAt === null) return this.toRecord(row);
      refuseWhileRunning(() => this.runningStepCount(tx, row.id), 'disable');
      this.adapter.setEnabledAt(tx, teamId, id, null);
      return this.toRecord({ ...row, enabledAt: null });
    });
  }

  delete(
    db: Db,
    teamId: string,
    id: string,
    opts?: { checkRunningWhenDisabled?: boolean },
  ): boolean {
    return db.transaction((tx) => {
      const row = this.row(tx, teamId, id);
      if (!row) return false;
      if (opts?.checkRunningWhenDisabled || row.enabledAt !== null) {
        refuseWhileRunning(() => this.runningStepCount(tx, row.id), 'delete');
      }
      return this.adapter.deleteRow(tx, teamId, id);
    });
  }

  async verify<TResult extends { ok: boolean; reason?: string }>(
    db: Db,
    teamId: string,
    id: string,
    options: VerifyConnectionOptions<TRow, TResult>,
  ): Promise<TResult & { check?: SubscriptionCheck }> {
    const row = this.requireRow(db, teamId, id);
    if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
      options.onInvalidated?.(row);
      return { ok: false, reason: 'auth' } as TResult & { check?: SubscriptionCheck };
    }
    claimRateWindow(
      options.windows ?? this.verificationWindows,
      db,
      row.id,
      'verification attempts',
    );
    const result = await timedCheck(() => options.run(row), {
      check: 'sign-in',
      command: options.command,
      via: options.via,
      model: null,
    });
    if (!result.ok) options.onInvalidated?.(row);
    if (options.saveCheck) {
      options.saveCheck(row, result, result.check);
    } else {
      this.adapter.setLastCheck(db, row.id, result.check);
    }
    return result;
  }
}
