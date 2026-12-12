import { z } from 'zod';

export const ACCOUNT_VENDORS = [
  'claude',
  'codex',
  'devin',
  'opencode',
  'antigravity',
  'xai',
  'copilot',
] as const;
export type AccountVendor = (typeof ACCOUNT_VENDORS)[number];
export const accountVendorSchema = z.enum(ACCOUNT_VENDORS);

/** Default 5-hour cooldown before an automatically switched-off account can be auto-selected again (Orca host-owned-settings.ts). */
export const DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS = 5 * 60 * 60 * 1000;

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

/** The account an OAR session runs on (`OarSession.account`); a resumed session keeps or updates it on switch. */
export const oarSessionAccountSchema = z.object({
  vendor: accountVendorSchema,
  accountId: z.string().min(1).max(64),
});
export type OarSessionAccount = z.infer<typeof oarSessionAccountSchema>;

export const ACCOUNT_SWITCH_STATES = ['switching', 'switched', 'blocked', 'aborted'] as const;
export const accountSwitchStateSchema = z.enum(ACCOUNT_SWITCH_STATES);
export type AccountSwitchState = z.infer<typeof accountSwitchStateSchema>;

export const ACCOUNT_SWITCH_REASONS = [
  'no-account',
  'history-cannot-move',
  'non-subscription',
  'owner-changed-selection',
  'setting-disabled',
] as const;
export const accountSwitchReasonSchema = z.enum(ACCOUNT_SWITCH_REASONS);
export type AccountSwitchReason = z.infer<typeof accountSwitchReasonSchema>;

/**
 * A worker stream's `lifecycle` record when its session changes account: `switching` while an automatic switch waits
 * for the turn to end, `switched` once the session resumed on `toAccountId`, `blocked` when no switch is possible,
 * and `aborted` when the owner manually changed the selection or disabled switching before the turn ended.
 */
export const ACCOUNT_SWITCH_EVENT = 'account_switch';
export const accountSwitchRecordSchema = z.object({
  event: z.literal(ACCOUNT_SWITCH_EVENT),
  state: accountSwitchStateSchema,
  vendor: accountVendorSchema,
  fromAccountId: z.string().min(1).max(64),
  toAccountId: z.string().min(1).max(64).optional(),
  automatic: z.boolean(),
  reason: accountSwitchReasonSchema.optional(),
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
