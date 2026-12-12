import { z } from 'zod';
import { type AccountVendor, accountVendorSchema } from './machine-capabilities.js';

// Runner accounts beyond what s119/s123 define: the reported accounts and the switch policy live in
// machine-capabilities.ts and team.ts, the login relay in protocol/sse.ts. This file holds the vendor names and the
// s125 switch records proposed in escalations/s119-runner-accounts.md.

/** Each vendor's product name, the same in every language. */
export const ACCOUNT_VENDOR_NAMES: Record<AccountVendor, string> = {
  claude: 'Claude',
  codex: 'Codex',
  devin: 'Devin',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  xai: 'xAI',
  copilot: 'GitHub Copilot',
};

/** The account an OAR session runs on (`OarSession.account`); a resumed session keeps it. */
export const oarSessionAccountSchema = z.object({
  vendor: accountVendorSchema,
  accountId: z.string().min(1).max(64),
});
export type OarSessionAccount = z.infer<typeof oarSessionAccountSchema>;

/**
 * A worker stream's `lifecycle` record when its session changes account: `switching` while an automatic switch waits
 * for the turn to end, `switched` once the session resumed on `toAccountId`, `blocked` when no switch is possible.
 */
export const ACCOUNT_SWITCH_EVENT = 'account_switch';
export const accountSwitchRecordSchema = z.object({
  event: z.literal(ACCOUNT_SWITCH_EVENT),
  state: z.enum(['switching', 'switched', 'blocked']),
  vendor: accountVendorSchema,
  fromAccountId: z.string().min(1).max(64),
  toAccountId: z.string().min(1).max(64).optional(),
  automatic: z.boolean(),
  reason: z.enum(['no-account', 'history-cannot-move', 'non-subscription']).optional(),
});
export type AccountSwitchRecord = z.infer<typeof accountSwitchRecordSchema>;

/** A Coordinator conversation row the server writes after a runner's account changes. */
export const ACCOUNT_SWITCHED_KIND = 'account_switched';
export const accountSwitchedContentSchema = z.object({
  kind: z.literal(ACCOUNT_SWITCHED_KIND),
  machineId: z.string().min(1),
  machineName: z.string().min(1),
  vendor: accountVendorSchema,
  fromLabel: z.string().min(1),
  toLabel: z.string().min(1),
  automatic: z.boolean(),
  /** How many running tasks continue on the new account. */
  moved: z.number().int().nonnegative(),
});
export type AccountSwitchedContent = z.infer<typeof accountSwitchedContentSchema>;
