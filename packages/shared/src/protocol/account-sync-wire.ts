import { z } from 'zod';
import {
  type AccountCopyFailure,
  accountSyncSchema,
  accountVendorSchema,
  claudeAuthorizeUrlSchema,
} from '../records/runner-accounts.js';

export const ACCOUNT_SYNC_MIN_RUNNER_PROTOCOL = 7;

const base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);

export const accountSyncAccountIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const accountSyncTransferIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
export const accountSyncPublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES = 256 * 1024;
const CIPHERTEXT_MAX_CHARS = Math.ceil(((ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES + 16) * 4) / 3);

export const accountSyncSealedSchema = z.object({
  v: z.literal(1),
  epk: accountSyncPublicKeySchema,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  ct: base64Url.min(22).max(CIPHERTEXT_MAX_CHARS),
});
export type AccountSyncSealed = z.infer<typeof accountSyncSealedSchema>;

export const accountSyncRunnerFailureSchema = z.enum([
  'runner-outdated',
  'source-signed-out',
  'check-failed',
] as const satisfies readonly AccountCopyFailure[]);
export type AccountSyncRunnerFailure = z.infer<typeof accountSyncRunnerFailureSchema>;

export const machineAccountSyncStreamEventSchemas = [
  z.object({
    type: z.literal('machine.account.sync.prepare'),
    transferId: accountSyncTransferIdSchema,
    vendor: accountVendorSchema,
  }),
  z.object({
    type: z.literal('machine.account.sync.export'),
    transferId: accountSyncTransferIdSchema,
    vendor: accountVendorSchema,
    accountId: accountSyncAccountIdSchema,
    targetMachineId: z.string().min(1).max(64),
    targetKey: accountSyncPublicKeySchema,
  }),
  z.object({
    type: z.literal('machine.account.sync.import'),
    transferId: accountSyncTransferIdSchema,
    vendor: accountVendorSchema,
    accountId: accountSyncAccountIdSchema,
    sealed: accountSyncSealedSchema,
  }),
  z.object({
    type: z.literal('machine.account.sync.authorize.start'),
    authorizeId: accountSyncTransferIdSchema,
    vendor: z.literal('claude'),
    accountId: accountSyncAccountIdSchema,
  }),
  z.object({
    type: z.literal('machine.account.sync.authorize.code'),
    authorizeId: accountSyncTransferIdSchema,
    code: z.string().min(1).max(4096),
  }),
  z.object({
    type: z.literal('machine.account.sync.authorize.cancel'),
    authorizeId: accountSyncTransferIdSchema,
  }),
] as const;

export const machineAccountSyncEventBodySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('key'),
    transferId: accountSyncTransferIdSchema,
    publicKey: accountSyncPublicKeySchema,
  }),
  z.object({
    kind: z.literal('sealed'),
    transferId: accountSyncTransferIdSchema,
    sealed: accountSyncSealedSchema,
  }),
  z.object({ kind: z.literal('imported'), transferId: accountSyncTransferIdSchema }),
  z.object({
    kind: z.literal('failed'),
    transferId: accountSyncTransferIdSchema,
    failure: accountSyncRunnerFailureSchema,
  }),
  z.object({
    kind: z.literal('authorize-url'),
    authorizeId: accountSyncTransferIdSchema,
    url: claudeAuthorizeUrlSchema,
  }),
  z.object({ kind: z.literal('authorized'), authorizeId: accountSyncTransferIdSchema }),
  z.object({ kind: z.literal('authorize-failed'), authorizeId: accountSyncTransferIdSchema }),
]);
export type MachineAccountSyncEventBody = z.infer<typeof machineAccountSyncEventBodySchema>;

export const startAccountSyncBodySchema = z.object({
  vendor: accountVendorSchema,
  sourceMachineId: z.string().min(1).max(64),
  accountId: accountSyncAccountIdSchema,
  targetMachineIds: z.array(z.string().min(1).max(64)).max(64),
  auto: z.boolean(),
});
export type StartAccountSyncBody = z.infer<typeof startAccountSyncBodySchema>;

export const retryAccountSyncBodySchema = z.object({
  machineIds: z.array(z.string().min(1).max(64)).min(1).max(64),
});

export const patchAccountSyncBodySchema = z.object({ auto: z.boolean() });

export const submitAccountSyncCodeBodySchema = z.object({ code: z.string().min(1).max(4096) });

export const accountSyncsResponseSchema = z.object({ syncs: z.array(accountSyncSchema) });
