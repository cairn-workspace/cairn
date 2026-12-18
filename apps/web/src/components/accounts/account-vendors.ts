import {
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  type AccountVendor,
  getOarHarnessDescriptor,
  type HarnessCredentialStorageMode,
  isHarnessRuntime,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
  OAR_RUNNER_ACCOUNT_VENDORS,
  OAR_SERVER_ONLY_ACCOUNT_VENDORS,
  type OarManagedHarnessRuntime,
} from '@cairn/shared';
import type { AccountHost } from '../../api/runner-accounts.js';
import type { TFunc } from '../../i18n/translate.js';
import { createColoredLobeMark } from '../../icons/lobehub-brand-colors.js';
import { AntigravityMark, ClaudeMark, DevinMark, OpenAIMark } from '../brand-marks.js';
import type { ProviderMark } from '../providers/provider-panel.js';
import { runtimeBrandMarkFor } from '../runtime-brand-icon.js';

export const SUBSCRIPTION_VENDORS: readonly AccountVendor[] = OAR_RUNNER_ACCOUNT_VENDORS;
const SERVER_ONLY_VENDORS: readonly AccountVendor[] = OAR_SERVER_ONLY_ACCOUNT_VENDORS;

const MARKS: Record<AccountVendor, ProviderMark> = {
  claude: ClaudeMark,
  codex: OpenAIMark,
  devin: DevinMark,
  opencode: createColoredLobeMark('opencode'),
  antigravity: AntigravityMark,
  codebuddy: runtimeBrandMarkFor('codebuddy') ?? OpenAIMark,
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

export interface AccountPlace {
  readonly host: AccountHost;
  readonly slot: MachineVendorAccounts;
  readonly account: MachineAccountEntry;
}

export interface AccountIdentity {
  readonly key: string;
  readonly lead: AccountPlace;
  readonly places: readonly AccountPlace[];
}

/**
 * The sign-in identity, else an email label, else the runner's account id: runners mint a random id for each login, so
 * only a fixed id (a CLI's own default login) matches across hosts.
 */
export function accountIdentityKey(
  account: Pick<MachineAccountEntry, 'id' | 'identity' | 'label'>,
) {
  const identity = account.identity?.trim().toLowerCase() ?? '';
  if (identity !== '') return `who:${identity}`;
  const label = account.label.trim().toLowerCase();
  return label.includes('@') ? `who:${label}` : `id:${account.id}`;
}

const usageAt = (place: AccountPlace) => place.account.usage?.updatedAt ?? -1;

export function accountIdentities(
  rows: readonly { host: AccountHost; slot: MachineVendorAccounts }[],
): AccountIdentity[] {
  const byKey = new Map<string, AccountPlace[]>();
  for (const { host, slot } of rows) {
    for (const account of slot.accounts) {
      const key = accountIdentityKey(account);
      const places = byKey.get(key);
      if (places === undefined) byKey.set(key, [{ host, slot, account }]);
      else places.push({ host, slot, account });
    }
  }
  return [...byKey].map(([key, places]) => {
    const usable = places.filter((place) => !needsSignIn(place.account));
    const lead = usable.reduce<AccountPlace | undefined>(
      (best, place) => (best === undefined || usageAt(place) > usageAt(best) ? place : best),
      undefined,
    );
    return { key, lead: lead ?? (places[0] as AccountPlace), places };
  });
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

export function isScopedWindow(
  window: Pick<MachineAccountUsageWindow, 'name' | 'id' | 'scope'>,
): boolean {
  if (window.scope?.kind === 'model') return true;
  return window.scope?.kind === 'models' && (window.id ?? window.name).startsWith('3p-');
}

export function orderedUsageWindows(
  account: Pick<MachineAccountEntry, 'usage'>,
): MachineAccountUsageWindow[] {
  const windows = visibleUsageWindows(account);
  return [...windows.filter((w) => !isScopedWindow(w)), ...windows.filter(isScopedWindow)];
}

function mostUsed(windows: readonly MachineAccountUsageWindow[]): MachineAccountUsageWindow | null {
  let worst: MachineAccountUsageWindow | null = null;
  for (const window of windows) {
    if (worst === null || window.usedPercent > worst.usedPercent) worst = window;
  }
  return worst;
}

export function headlineWindow(account: MachineAccountEntry): MachineAccountUsageWindow | null {
  const windows = visibleUsageWindows(account);
  return mostUsed(windows.filter((w) => !isScopedWindow(w))) ?? mostUsed(windows);
}

export function strainedScopedPool(
  account: MachineAccountEntry,
): { name: string; usedPercent: number } | null {
  let worst: { name: string; usedPercent: number } | null = null;
  for (const window of visibleUsageWindows(account)) {
    if (!isScopedWindow(window) || window.usedPercent < 90) continue;
    if (worst === null || window.usedPercent > worst.usedPercent) {
      worst = { name: scopeName(window), usedPercent: window.usedPercent };
    }
  }
  return worst;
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

function scopeName(window: Pick<MachineAccountUsageWindow, 'name' | 'scope'>): string {
  const scope = window.scope;
  const raw =
    (scope?.kind === 'model' || scope?.kind === 'models') && scope.name.trim() !== ''
      ? scope.name.trim()
      : window.name;
  return MODEL_SCOPE_NAMES[raw.toLowerCase()] ?? raw;
}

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

export type HarnessTierId = HarnessCredentialStorageMode;

export interface HarnessTierEntry {
  readonly id: OarManagedHarnessRuntime;
  readonly name: string;
  readonly tier: HarnessTierId;
  readonly configuredVendor?: AccountVendor;
}

export const HARNESS_TIER_META: Readonly<
  Record<
    HarnessTierId,
    {
      readonly shortLabel: string;
      readonly title: string;
      readonly summary: string;
    }
  >
> = {
  directory_isolated: {
    shortLabel: '目录隔离',
    title: '目录隔离订阅池',
    summary: '每个账号分配独立配置目录（共享会话历史，隔离凭据），同一台执行机可同时并发多个账号。',
  },
  vault_hotswap: {
    shortLabel: '快照热切',
    title: '保险库快照热切池',
    summary:
      '原生 CLI 写死单机全局槽位；Cairn 保存多份账号快照到加密保险库，限流时单机自动覆写热切，跨执行机可直接并发。',
  },
  api_key_pool: {
    shortLabel: 'API Key 池',
    title: 'API Key / 网关凭据池',
    summary: '按进程注入对应 API Key 与 Base URL，天然并发无冲突，同时可作为订阅耗尽时的末端兜底。',
  },
};

export function vendorTierOf(vendor: AccountVendor): HarnessTierId {
  return isHarnessRuntime(vendor)
    ? getOarHarnessDescriptor(vendor).credentialStorage
    : 'api_key_pool';
}

export function providerMatchesVendor(
  providerId: string,
  label: string,
  vendor: AccountVendor,
): boolean {
  const id = providerId.toLowerCase();
  const lbl = label.toLowerCase();
  switch (vendor) {
    case 'claude':
      return id.includes('anthropic') || lbl.includes('anthropic') || id.includes('claude');
    case 'codex':
      return id === 'openai' || id.includes('codex');
    case 'devin':
      return id.includes('devin');
    case 'opencode':
      return id.includes('opencode');
    case 'antigravity':
      return id.includes('gemini') || id.includes('google') || id.includes('antigravity');
    case 'codebuddy':
      return id.includes('codebuddy') || lbl.includes('codebuddy');
    case 'xai':
      return id === 'xai' || id.includes('grok');
    case 'copilot':
      return id.includes('copilot');
  }
}
