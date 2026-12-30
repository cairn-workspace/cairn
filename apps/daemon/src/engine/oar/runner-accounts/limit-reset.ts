import type { AvailableInstallation, LimitResetResult } from '@cairn/oar-runtime';
import {
  ACCOUNT_LIMIT_RESET_STATUSES,
  type AccountLimitResetStatus,
  type MachineAccountLimitResetEntry,
  type MachineAccountLimitResets,
  type RunnerAccountChangeRefusal,
} from '@cairn/shared';
import { AccountQuotaRefreshRefusalError } from './quota-refresh.js';
import {
  AccountStillSignedInError,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
} from './types.js';

interface LimitResetDedupeState {
  readonly redeemedKeys: Set<string>;
  readonly inFlight: Map<string, Promise<void>>;
}

const dedupeByOwner = new WeakMap<object, LimitResetDedupeState>();

function dedupeStateFor(owner: object): LimitResetDedupeState {
  let state = dedupeByOwner.get(owner);
  if (state === undefined) {
    state = { redeemedKeys: new Set(), inFlight: new Map() };
    dedupeByOwner.set(owner, state);
  }
  return state;
}

export class AccountLimitResetRefusalError extends Error {
  readonly refusal: RunnerAccountChangeRefusal;

  constructor(refusal: RunnerAccountChangeRefusal, message: string) {
    super(message);
    this.name = 'AccountLimitResetRefusalError';
    this.refusal = refusal;
  }
}

export function classifyAccountChangeRefusal(error: unknown): RunnerAccountChangeRefusal {
  if (error instanceof AccountStillSignedInError) return 'still-signed-in';
  if (error instanceof AccountLimitResetRefusalError) return error.refusal;
  if (error instanceof AccountQuotaRefreshRefusalError) return error.refusal;
  return 'not-applied';
}

function parseExpiresAtMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return undefined;
}

export function parseProbedLimitResets(raw: unknown): MachineAccountLimitResets | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as { available?: unknown; resets?: unknown };
  if (typeof obj.available !== 'number' || !Number.isFinite(obj.available) || obj.available < 0) {
    return undefined;
  }
  const available = Math.trunc(obj.available);
  let resets: MachineAccountLimitResetEntry[] | undefined;
  if (Array.isArray(obj.resets)) {
    const parsed = obj.resets
      .map((entry): MachineAccountLimitResetEntry | null => {
        if (!entry || typeof entry !== 'object') return null;
        const row = entry as {
          id?: unknown;
          status?: unknown;
          title?: unknown;
          expiresAt?: unknown;
        };
        if (typeof row.id !== 'string' || row.id.trim() === '') return null;
        const status: AccountLimitResetStatus =
          typeof row.status === 'string' &&
          (ACCOUNT_LIMIT_RESET_STATUSES as readonly string[]).includes(row.status)
            ? (row.status as AccountLimitResetStatus)
            : 'unknown';
        const title =
          typeof row.title === 'string' && row.title.trim() !== ''
            ? row.title.trim().slice(0, 200)
            : undefined;
        const expiresAt = parseExpiresAtMs(row.expiresAt);
        return {
          id: row.id.trim().slice(0, 128),
          status,
          ...(title !== undefined ? { title } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
      })
      .filter((entry): entry is MachineAccountLimitResetEntry => entry !== null)
      .slice(0, 32);
    if (parsed.length > 0) resets = parsed;
  }
  return { available, ...(resets !== undefined ? { resets } : {}) };
}

function throwForLimitResetResult(result: LimitResetResult): void {
  switch (result.kind) {
    case 'reset':
    case 'already_redeemed':
      return;
    case 'no_reset':
      throw new AccountLimitResetRefusalError(
        'no-reset',
        'No limit resets are available for this account.',
      );
    case 'nothing_to_reset':
      throw new AccountLimitResetRefusalError(
        'no-reset',
        'No limit currently needs resetting on this account.',
      );
    case 'unsupported':
      if (result.reason === 'consent_required') {
        throw new AccountLimitResetRefusalError(
          'consent-required',
          'This reset requires fiveHourLimitConsent because the 5-hour limit is reached; the client cannot confirm it yet.',
        );
      }
      throw new AccountLimitResetRefusalError(
        'not-applied',
        `Limit reset is not supported on this runner (${result.reason}).`,
      );
    case 'reauth_required':
      throw new AccountLimitResetRefusalError(
        'not-applied',
        `Account requires sign-in before redeeming a limit reset (${result.reason}).`,
      );
    case 'not_attempted':
      throw new AccountLimitResetRefusalError(
        'not-applied',
        `Limit reset could not be attempted (${result.reason}).`,
      );
    case 'unknown':
      throw new AccountLimitResetRefusalError(
        'not-applied',
        'The runtime did not confirm whether the limit reset succeeded.',
      );
  }
}

export interface RedeemLimitResetInput {
  readonly idempotencyKey: string;
  readonly resetId?: string;
}

export interface RedeemLimitResetContext {
  readonly owner: object;
  readonly accountExists: boolean;
  readonly runtime: RunnerAccountRuntime;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
}

export async function redeemRunnerAccountLimitReset(
  ctx: RedeemLimitResetContext,
  vendor: RunnerAccountVendor,
  accountId: string,
  input: RedeemLimitResetInput,
): Promise<void> {
  if (!ctx.accountExists) {
    throw new AccountLimitResetRefusalError(
      'not-applied',
      `Account ${accountId} was not found for ${vendor}.`,
    );
  }
  const dedupe = dedupeStateFor(ctx.owner);
  const key = `${vendor}:${accountId}:${input.idempotencyKey}`;
  if (dedupe.redeemedKeys.has(key)) return;
  const active = dedupe.inFlight.get(key);
  if (active !== undefined) return active;

  const task = (async () => {
    const redeemFn = ctx.runtime.redeemLimitReset;
    if (typeof redeemFn !== 'function') {
      throw new AccountLimitResetRefusalError(
        'not-applied',
        `${vendor} does not support limit resets on this runner.`,
      );
    }
    const inst =
      typeof ctx.runtime.installation === 'function'
        ? await ctx.runtime.installation()
        : { kind: 'not_found' as const };
    if (inst.kind !== 'available') {
      throw new AccountLimitResetRefusalError(
        'not-applied',
        `${vendor} is not installed on this runner.`,
      );
    }
    const result = await redeemFn(inst as AvailableInstallation, {
      idempotencyKey: input.idempotencyKey,
      ...(input.resetId !== undefined ? { resetId: input.resetId } : {}),
      env: ctx.env,
      timeoutMs: ctx.timeoutMs,
    });
    throwForLimitResetResult(result);
    dedupe.redeemedKeys.add(key);
  })();

  dedupe.inFlight.set(key, task);
  try {
    await task;
  } finally {
    dedupe.inFlight.delete(key);
  }
}
