import {
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  type AccountVendor,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
} from '@cairn/shared';
import type { AccountHost } from '../../api/runner-accounts.js';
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

const VENDOR_LABEL_PREFIXES: readonly string[] = [
  ...Object.values(ACCOUNT_VENDOR_NAMES).map((name) => name.toLowerCase()),
  'default',
];

function isGenericAccountLabel(label: string): boolean {
  const lower = label.trim().toLowerCase();
  if (lower === '') return true;
  return VENDOR_LABEL_PREFIXES.some((name) => lower === name || lower.startsWith(`${name} `));
}

export function accountLabel(account: Pick<MachineAccountEntry, 'label' | 'identity'>): string {
  const label = account.label.trim();
  const identity = account.identity?.trim() ?? '';
  if (identity !== '' && isGenericAccountLabel(label)) {
    return identity;
  }
  return label !== '' ? label : identity;
}

export function accountDetail(
  account: Pick<MachineAccountEntry, 'label' | 'identity' | 'plan'> & { readonly id?: string },
): string {
  const primary = accountLabel(account).trim().toLowerCase();
  const identity = account.identity?.trim() ?? '';
  const plan = account.plan?.trim() ?? '';
  const parts: string[] = [];
  if (identity !== '' && identity.toLowerCase() !== primary) {
    parts.push(identity);
  }
  if (
    plan !== '' &&
    plan.toLowerCase() !== primary &&
    plan.toLowerCase() !== identity.toLowerCase()
  ) {
    parts.push(plan);
  }
  return parts.join(' · ');
}

export function activeAccountOf(slot: MachineVendorAccounts): MachineAccountEntry | null {
  if (slot.activeAccountId === null) return null;
  return slot.accounts.find((account) => account.id === slot.activeAccountId) ?? null;
}

export const needsSignIn = (account: MachineAccountEntry) =>
  account.state === 'signed-out' || account.state === 'expired';

/** An account that waits on the owner: out of quota or needs sign-in. */
export const accountNeedsYou = (_host: AccountHost, account: MachineAccountEntry) =>
  account.state === 'limited' || needsSignIn(account);

/** A host's accounts can change only while it is online; a signed-out or expired account cannot be made current. */
export function pickBlocked(host: AccountHost, account: MachineAccountEntry): boolean {
  return !host.online || needsSignIn(account);
}

export function visibleUsageWindows(
  account: Pick<MachineAccountEntry, 'usage'>,
): MachineAccountUsageWindow[] {
  return account.usage?.windows ?? [];
}

/** The window closest to running out. */
export function tightestWindow(account: MachineAccountEntry): MachineAccountUsageWindow | null {
  let tightest: MachineAccountUsageWindow | null = null;
  for (const window of visibleUsageWindows(account)) {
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

export type AccountWindowLike =
  | string
  | Pick<MachineAccountUsageWindow, 'name' | 'id' | 'durationMs' | 'scope'>;

const FIVE_HOUR_MS = 18_000_000;
const ONE_DAY_MS = 86_400_000;
const SEVEN_DAY_MS = 604_800_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_MINUTE_MS = 60_000;

function resolveWindowPeriod(
  rawKey: string,
  durationMs: number | undefined,
  t: TFunc,
): string | null {
  if (
    rawKey === 'five_hour' ||
    rawKey === '5h' ||
    rawKey.endsWith('_5h') ||
    rawKey.endsWith('-5h') ||
    durationMs === FIVE_HOUR_MS
  ) {
    return t('5 小时');
  }
  if (
    rawKey === 'seven_day' ||
    rawKey === '7d' ||
    rawKey.startsWith('seven_day_') ||
    rawKey.endsWith('_weekly') ||
    rawKey.endsWith('-weekly') ||
    durationMs === SEVEN_DAY_MS
  ) {
    return t('每周');
  }
  if (rawKey === 'monthly' || rawKey === 'billing_period') {
    const known = WINDOW_LABELS[rawKey];
    return known === undefined ? null : t(known);
  }
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    if (durationMs >= 28 * ONE_DAY_MS && durationMs <= 31 * ONE_DAY_MS) {
      return t('每月');
    }
    if (durationMs === ONE_DAY_MS) {
      return t('每天');
    }
    if (durationMs % ONE_DAY_MS === 0) {
      return t('{n} 天', { n: durationMs / ONE_DAY_MS });
    }
    if (durationMs % ONE_HOUR_MS === 0) {
      return t('{n} 小时', { n: durationMs / ONE_HOUR_MS });
    }
    if (durationMs % ONE_MINUTE_MS === 0) {
      return t('{n} 分钟', { n: durationMs / ONE_MINUTE_MS });
    }
  }
  const fallback = WINDOW_LABELS[rawKey];
  return fallback === undefined ? null : t(fallback);
}

const MODEL_SCOPE_NAMES: Record<string, string> = {
  'gemini models': 'Gemini',
  'claude and gpt models': 'Claude / GPT',
};

export function windowLabel(input: AccountWindowLike, t: TFunc): string {
  const win = typeof input === 'string' ? { name: input } : input;
  const rawKey = (win.id ?? win.name).trim();
  const directByKey = WINDOW_LABELS[rawKey];
  if (directByKey !== undefined) return t(directByKey);
  const directByName = WINDOW_LABELS[win.name];
  if (directByName !== undefined) return t(directByName);

  const scope = win.scope;
  const rawScopeName =
    (scope?.kind === 'model' || scope?.kind === 'models') && scope.name.trim() !== ''
      ? scope.name.trim()
      : null;
  const modelScopeName =
    rawScopeName === null ? null : (MODEL_SCOPE_NAMES[rawScopeName.toLowerCase()] ?? rawScopeName);

  const period = resolveWindowPeriod(rawKey, win.durationMs, t);
  if (modelScopeName !== null) {
    return period !== null ? `${modelScopeName} · ${period}` : modelScopeName;
  }
  return period ?? win.name;
}
