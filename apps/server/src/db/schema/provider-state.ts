import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { epochMs, json } from './helpers.js';

export const PROVIDER_CREDENTIAL_STATES = [
  'healthy',
  'usage_limit',
  'credential_terminal',
  'permission_error',
  'provider_error',
] as const;
export type ProviderCredentialStateName = (typeof PROVIDER_CREDENTIAL_STATES)[number];

export interface ProviderCredentialStateErrorDetail {
  failure?: string;
  credential?: string;
  status?: number;
  reason?: string;
  rateLimitType?: string;
  machineId?: string | null;
  accountId?: string | null;
  quotaGroup?: string | null;
}

export interface ProviderCredentialStateDetail extends ProviderCredentialStateErrorDetail {
  lastError?: ProviderCredentialStateErrorDetail;
  accountUsage?: string;
}

export const providerCredentialState = sqliteTable(
  'provider_credential_state',
  {
    provider: text('provider').notNull(),
    credentialFingerprint: text('credentialFingerprint').notNull(),
    state: text('state').$type<ProviderCredentialStateName>().notNull().default('healthy'),
    resetAt: epochMs('resetAt'),
    appealUrl: text('appealUrl'),
    verificationUrl: text('verificationUrl'),
    detail: json<ProviderCredentialStateDetail>('detail'),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.credentialFingerprint] })],
);
