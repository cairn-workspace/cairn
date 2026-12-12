import {
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  type AccountVendor,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
  SYSTEM_ACCOUNT_ID,
} from '@cairn/shared';
import { type AccountHost, isCoordinatorHost } from '../../api/runner-accounts.js';
import type { TFunc } from '../../i18n/translate.js';
import { createColoredLobeMark } from '../../icons/lobehub-brand-colors.js';
import { AntigravityMark, ClaudeMark, DevinMark, OpenAIMark } from '../brand-marks.js';
import type { ProviderMark } from '../providers/provider-panel.js';

/** The subscription vendors every page lists, in this order; `xai` and `copilot` follow only where the server has them. */
export const SUBSCRIPTION_VENDORS: readonly AccountVendor[] = [
  'claude',
  'codex',
  'devin',
  'opencode',
  'antigravity',
];
const SERVER_ONLY_VENDORS: readonly AccountVendor[] = ['xai', 'copilot'];

const MARKS: Record<AccountVendor, ProviderMark> = {
  claude: ClaudeMark,
  codex: OpenAIMark,
  devin: DevinMark,
  opencode: createColoredLobeMark('opencode'),
  antigravity: AntigravityMark,
  xai: createColoredLobeMark('xai'),
  copilot: createColoredLobeMark('github-copilot'),
};

export const VENDOR_MARKS = Object.fromEntries(
  ACCOUNT_VENDORS.map((vendor) => [
    vendor,
    { name: ACCOUNT_VENDOR_NAMES[vendor], Mark: MARKS[vendor] },
  ]),
) as Record<AccountVendor, { name: string; Mark: ProviderMark }>;

/** The vendors to list: the five subscriptions always, then any server-only vendor a host reports. */
export function listedVendors(hosts: readonly AccountHost[]): AccountVendor[] {
  return [
    ...SUBSCRIPTION_VENDORS,
    ...SERVER_ONLY_VENDORS.filter((vendor) =>
      hosts.some((host) => host.accounts[vendor] !== undefined),
    ),
  ];
}

export const isSystemAccount = (account: Pick<MachineAccountEntry, 'id'>) =>
  account.id === SYSTEM_ACCOUNT_ID;

export function accountLabel(account: MachineAccountEntry, t: TFunc): string {
  return isSystemAccount(account) ? t('系统默认') : account.label;
}

export function activeAccountOf(slot: MachineVendorAccounts): MachineAccountEntry | null {
  return slot.accounts.find((account) => account.id === slot.activeAccountId) ?? null;
}

export const needsSignIn = (account: MachineAccountEntry) =>
  account.state === 'signed-out' || account.state === 'expired';

/**
 * The Coordinator's 系统默认 before anyone signs it in: a Coordinator without a subscription account rests there and
 * uses its API keys, so nothing waits on the owner (a runner's 系统默认 signed out does: its tasks need that login).
 */
export const restsSignedOut = (host: AccountHost, account: MachineAccountEntry) =>
  isCoordinatorHost(host) && isSystemAccount(account) && account.state === 'signed-out';

/** An account that waits on the owner: out of quota, or signed out where its host needs it. */
export const accountNeedsYou = (host: AccountHost, account: MachineAccountEntry) =>
  (account.state === 'limited' || needsSignIn(account)) && !restsSignedOut(host, account);

/** A host's accounts can change only while it is online; a signed-out or expired account cannot be made current. */
export function pickBlocked(host: AccountHost, account: MachineAccountEntry): boolean {
  return !host.online || needsSignIn(account);
}

/** The window closest to running out. */
export function tightestWindow(account: MachineAccountEntry): MachineAccountUsageWindow | null {
  let tightest: MachineAccountUsageWindow | null = null;
  for (const window of account.usage?.windows ?? []) {
    if (tightest === null || window.usedPercent > tightest.usedPercent) tightest = window;
  }
  return tightest;
}

/** The current account of a host that needs the owner: out of quota or signed out. */
export function hostNeedsYou(host: AccountHost): boolean {
  if (!host.online) return false;
  return Object.values(host.accounts).some((slot) => {
    const active = slot === undefined ? null : activeAccountOf(slot);
    return active !== null && accountNeedsYou(host, active);
  });
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 小时',
  seven_day: '每周',
  monthly: '每月',
  billing_period: '计费周期',
  'gemini-5h': 'Gemini · 5 小时',
  'gemini-weekly': 'Gemini · 每周',
  '3p-5h': 'Claude / GPT · 5 小时',
  '3p-weekly': 'Claude / GPT · 每周',
};

export function windowLabel(name: string, t: TFunc): string {
  const known = WINDOW_LABELS[name];
  return known === undefined ? name : t(known);
}
