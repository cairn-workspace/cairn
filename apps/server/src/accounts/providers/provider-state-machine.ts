import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  type ProviderCredentialStateDetail,
  type ProviderCredentialStateErrorDetail,
  type ProviderCredentialStateName,
  providerCredentialState,
} from '../../db/schema.js';

export interface ProviderFailureEvidence {
  provider: string;
  credentialFingerprint: string;
  failure: string;
  credential?: 'missing' | 'rejected' | null;
  status?: number | null;
  reason?: string | null;
  resetsAt?: string | number | null;
  rateLimitType?: string | null;
  appealUrl?: string | null;
  verificationUrl?: string | null;
  machineId?: string | null;
  accountId?: string | null;
  quotaGroup?: string | null;
}

export interface ProviderAccountUsageWindow {
  label?: string;
  usedRatio?: number;
  resetsAt?: string | number | null;
}

export type ProviderAccountUsageSnapshot =
  | {
      kind: 'available';
      rateLimited?: boolean;
      windows?: readonly ProviderAccountUsageWindow[];
    }
  | { kind: 'reauth_required'; reason?: string }
  | { kind: 'unavailable'; reason?: string }
  | { kind: 'unsupported'; reason?: string };

export interface ProviderAccountUsageEvidence {
  provider: string;
  credentialFingerprint: string;
  snapshot: ProviderAccountUsageSnapshot;
}

type ProviderCredentialStateRow = typeof providerCredentialState.$inferSelect;

function assertKey(provider: string, credentialFingerprint: string): void {
  if (provider.trim() === '') throw new Error('provider is required');
  if (credentialFingerprint.trim() === '') throw new Error('credentialFingerprint is required');
}

function resetMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function failureDetail(input: ProviderFailureEvidence): ProviderCredentialStateErrorDetail {
  return {
    ...(input.failure === '' ? {} : { failure: input.failure }),
    ...(input.credential ? { credential: input.credential } : {}),
    ...(typeof input.status === 'number' ? { status: input.status } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.rateLimitType ? { rateLimitType: input.rateLimitType } : {}),
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.quotaGroup ? { quotaGroup: input.quotaGroup } : {}),
  };
}

function classifyFailure(input: ProviderFailureEvidence): ProviderCredentialStateName {
  const text = `${input.failure} ${input.reason ?? ''}`.toLowerCase();
  if (
    (input.failure === 'auth' && input.credential === 'rejected') ||
    /tos_violation|terms of service|credential (?:revoked|disabled)|account (?:revoked|disabled)|revoked credential|disabled credential/.test(
      text,
    )
  ) {
    return 'credential_terminal';
  }
  if (
    input.failure === 'quota' ||
    input.failure === 'rate_limited' ||
    input.failure === 'billing'
  ) {
    return 'usage_limit';
  }
  if (
    input.status === 403 ||
    input.verificationUrl ||
    /permission_denied|permission denied|missing scope|scope_missing|verification required/.test(
      text,
    )
  ) {
    return 'permission_error';
  }
  if (input.failure === 'auth') return 'credential_terminal';
  return 'provider_error';
}

function accountUsageReset(
  windows: readonly ProviderAccountUsageWindow[] | undefined,
): number | null {
  if (windows === undefined || windows.length === 0) return null;
  const exhausted = windows.filter((window) => (window.usedRatio ?? 0) >= 1);
  const candidates = exhausted.length > 0 ? exhausted : windows;
  const resets = candidates
    .map((window) => resetMs(window.resetsAt))
    .filter((value): value is number => value !== null);
  return resets.length === 0 ? null : Math.min(...resets);
}

export class ProviderCredentialStateMachine {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  read(provider: string, credentialFingerprint: string): ProviderCredentialStateRow {
    assertKey(provider, credentialFingerprint);
    return (
      this.row(provider, credentialFingerprint) ?? {
        provider,
        credentialFingerprint,
        state: 'healthy',
        resetAt: null,
        appealUrl: null,
        verificationUrl: null,
        detail: null,
        updatedAt: 0,
      }
    );
  }

  recordFailure(input: ProviderFailureEvidence): ProviderCredentialStateRow {
    assertKey(input.provider, input.credentialFingerprint);
    const existing = this.row(input.provider, input.credentialFingerprint);
    const nextState = classifyFailure(input);
    const evidence = failureDetail(input);

    if (existing?.state === 'credential_terminal' && nextState !== 'credential_terminal') {
      return this.write(input.provider, input.credentialFingerprint, {
        state: existing.state,
        resetAt: existing.resetAt,
        appealUrl: existing.appealUrl,
        verificationUrl: existing.verificationUrl,
        detail: { ...(existing.detail ?? {}), lastError: evidence },
      });
    }

    return this.write(input.provider, input.credentialFingerprint, {
      state: nextState,
      resetAt:
        nextState === 'usage_limit'
          ? (resetMs(input.resetsAt) ??
            (existing?.state === 'usage_limit' ? existing.resetAt : null))
          : null,
      appealUrl:
        nextState === 'credential_terminal'
          ? (input.appealUrl ??
            (existing?.state === 'credential_terminal' ? existing.appealUrl : null))
          : null,
      verificationUrl:
        nextState === 'permission_error'
          ? (input.verificationUrl ??
            (existing?.state === 'permission_error' ? existing.verificationUrl : null))
          : null,
      detail: evidence,
    });
  }

  recordAccountUsage(input: ProviderAccountUsageEvidence): ProviderCredentialStateRow {
    assertKey(input.provider, input.credentialFingerprint);
    const existing = this.row(input.provider, input.credentialFingerprint);
    const snapshot = input.snapshot;
    let transition: {
      state: ProviderCredentialStateName;
      resetAt: number | null;
      detail: ProviderCredentialStateDetail | null;
    } | null = null;

    if (snapshot.kind === 'available') {
      transition =
        snapshot.rateLimited === true
          ? {
              state: 'usage_limit',
              resetAt: accountUsageReset(snapshot.windows),
              detail: { accountUsage: 'available', reason: 'rateLimited' },
            }
          : { state: 'healthy', resetAt: null, detail: null };
    } else if (snapshot.kind === 'reauth_required') {
      transition = {
        state: snapshot.reason === 'scope_missing' ? 'permission_error' : 'credential_terminal',
        resetAt: null,
        detail: {
          accountUsage: 'reauth_required',
          ...(snapshot.reason ? { reason: snapshot.reason } : {}),
        },
      };
    } else if (snapshot.kind === 'unavailable') {
      transition = {
        state:
          snapshot.reason === 'access_token_expired' ? 'credential_terminal' : 'provider_error',
        resetAt: null,
        detail: {
          accountUsage: 'unavailable',
          ...(snapshot.reason ? { reason: snapshot.reason } : {}),
        },
      };
    }

    if (transition === null) return this.read(input.provider, input.credentialFingerprint);
    if (existing?.state === 'credential_terminal' && transition.state !== 'credential_terminal') {
      return existing;
    }
    return this.write(input.provider, input.credentialFingerprint, {
      state: transition.state,
      resetAt: transition.resetAt,
      appealUrl: null,
      verificationUrl: null,
      detail: transition.detail,
    });
  }

  resetCredential(provider: string, credentialFingerprint: string): ProviderCredentialStateRow {
    assertKey(provider, credentialFingerprint);
    return this.write(provider, credentialFingerprint, {
      state: 'healthy',
      resetAt: null,
      appealUrl: null,
      verificationUrl: null,
      detail: null,
    });
  }

  private row(
    provider: string,
    credentialFingerprint: string,
  ): ProviderCredentialStateRow | undefined {
    return this.db
      .select()
      .from(providerCredentialState)
      .where(
        and(
          eq(providerCredentialState.provider, provider),
          eq(providerCredentialState.credentialFingerprint, credentialFingerprint),
        ),
      )
      .get();
  }

  private write(
    provider: string,
    credentialFingerprint: string,
    values: {
      state: ProviderCredentialStateName;
      resetAt: number | null;
      appealUrl: string | null;
      verificationUrl: string | null;
      detail: ProviderCredentialStateDetail | null;
    },
  ): ProviderCredentialStateRow {
    const updatedAt = this.now();
    const existing = this.row(provider, credentialFingerprint);
    if (existing === undefined) {
      this.db
        .insert(providerCredentialState)
        .values({ provider, credentialFingerprint, ...values, updatedAt })
        .run();
    } else {
      this.db
        .update(providerCredentialState)
        .set({ ...values, updatedAt })
        .where(
          and(
            eq(providerCredentialState.provider, provider),
            eq(providerCredentialState.credentialFingerprint, credentialFingerprint),
          ),
        )
        .run();
    }
    const row = this.row(provider, credentialFingerprint);
    if (row === undefined) throw new Error('provider credential state write did not persist');
    return row;
  }
}
