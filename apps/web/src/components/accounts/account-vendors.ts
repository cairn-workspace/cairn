import {
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  type AccountVendor,
  accountIdentityKey,
  accountNeedsSignIn,
  idOfAccountIdIdentity,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
  OAR_RUNNER_ACCOUNT_VENDORS,
  OAR_SERVER_ONLY_ACCOUNT_VENDORS,
} from '@cairn/shared';
import { type AccountHost, isCoordinatorHost } from '../../api/runner-accounts.js';
import type { TFunc } from '../../i18n/translate.js';
import { createColoredLobeMark } from '../../icons/lobehub-brand-colors.js';
import { AntigravityMark, ClaudeMark, DevinMark, DoubaoMark, OpenAIMark } from '../brand-marks.js';
import { machineOsIdentity } from '../machine-label.js';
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
  doubao: DoubaoMark,
};

export const VENDOR_MARKS = Object.fromEntries(
  ACCOUNT_VENDORS.map((vendor) => [
    vendor,
    { name: ACCOUNT_VENDOR_NAMES[vendor], Mark: MARKS[vendor] },
  ]),
) as Record<AccountVendor, { name: string; Mark: ProviderMark }>;

const VENDOR_ORDER: readonly AccountVendor[] = [...SUBSCRIPTION_VENDORS, ...SERVER_ONLY_VENDORS];

export function listedVendors(hosts: readonly AccountHost[]): AccountVendor[] {
  return VENDOR_ORDER.filter((vendor) =>
    hosts.some((host) => (host.accounts[vendor]?.accounts.length ?? 0) > 0),
  );
}

export function addableVendors(hosts: readonly AccountHost[]): AccountVendor[] {
  return VENDOR_ORDER.filter(
    (vendor) =>
      SUBSCRIPTION_VENDORS.includes(vendor) ||
      hosts.some((host) => host.accounts[vendor] !== undefined),
  );
}

export function hostSignsIn(host: AccountHost, vendor: AccountVendor): boolean {
  return host.accounts[vendor]?.canSignIn !== false;
}

export function signInVendors(hosts: readonly AccountHost[]): AccountVendor[] {
  return VENDOR_ORDER.filter((vendor) => hosts.some((host) => host.accounts[vendor] !== undefined));
}

const VENDOR_LABEL_PREFIXES: readonly string[] = [
  ...Object.values(ACCOUNT_VENDOR_NAMES).map((name) => name.toLowerCase()),
  'default',
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ACCOUNT_VENDOR_COMPANIES: Record<AccountVendor, string> = {
  claude: 'Anthropic',
  codex: 'OpenAI',
  devin: 'Cognition',
  opencode: 'OpenCode',
  antigravity: 'Google',
  codebuddy: ACCOUNT_VENDOR_NAMES.codebuddy,
  xai: 'xAI',
  copilot: 'GitHub',
  doubao: ACCOUNT_VENDOR_NAMES.doubao,
};

const RUNNER_ACCOUNT_ID = /^acct_[0-9a-f]{6,}$/i;

const isRunnerMintedId = (text: string) => UUID.test(idOfAccountIdIdentity(text) ?? '');

function isGenericAccountLabel(label: string): boolean {
  const lower = label.trim().toLowerCase();
  if (lower === '' || isRunnerMintedId(label.trim()) || RUNNER_ACCOUNT_ID.test(lower)) return true;
  return VENDOR_LABEL_PREFIXES.some((name) => lower === name || lower.startsWith(`${name} `));
}

function identityNamingSomeone(account: Pick<MachineAccountEntry, 'identity'>): string {
  const identity = account.identity?.trim() ?? '';
  return isRunnerMintedId(identity) ? '' : identity;
}

export function accountLabel(account: Pick<MachineAccountEntry, 'label' | 'identity'>): string {
  const label = account.label.trim();
  const identity = identityNamingSomeone(account);
  if (!isGenericAccountLabel(label)) return label;
  return identity !== '' || isRunnerMintedId(label) ? identity : label;
}

export function accountName(
  vendor: AccountVendor,
  account: Pick<MachineAccountEntry, 'label' | 'identity'>,
  t: TFunc,
) {
  return accountKnown(account)
    ? accountLabel(account)
    : t('{vendor} 账号', { vendor: ACCOUNT_VENDOR_NAMES[vendor] });
}

export function accountIdentityNote(account: Pick<MachineAccountEntry, 'label' | 'identity'>) {
  const identity = identityNamingSomeone(account);
  return identity !== '' &&
    idOfAccountIdIdentity(identity) === null &&
    identity.toLowerCase() !== accountLabel(account).trim().toLowerCase()
    ? identity
    : '';
}

export function accountKnown(account: Pick<MachineAccountEntry, 'label' | 'identity'>): boolean {
  return identityNamingSomeone(account) !== '' || !isGenericAccountLabel(account.label);
}

const PLAN_FAMILIES: readonly string[] = [
  'google ai',
  'github copilot',
  'chatgpt',
  'supergrok',
  ...Object.values(ACCOUNT_VENDOR_NAMES).map((name) => name.toLowerCase()),
];

export function planBadgeLabel(plan: string | undefined): string {
  const raw = plan?.trim() ?? '';
  const lower = raw.toLowerCase();
  const family = PLAN_FAMILIES.find((name) => lower.startsWith(`${name} `));
  const tier = family === undefined ? raw : raw.slice(family.length).trim();
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

const POSSESSIVE = /^\S+['\u2019]s\s+(?=\S)/u;

export function hostShortName(
  host: Pick<AccountHost, 'id' | 'name'>,
  hosts: readonly Pick<AccountHost, 'id' | 'name'>[],
): string {
  const short = host.name.replace(POSSESSIVE, '');
  if (short === host.name) return host.name;
  const clash = hosts.some(
    (other) => other.id !== host.id && other.name.replace(POSSESSIVE, '') === short,
  );
  return clash ? host.name : short;
}

export function hostOsWord(host: Pick<AccountHost, 'name' | 'capabilities'>): string | null {
  const os = machineOsIdentity({ capabilities: host.capabilities });
  if (os === null) return null;
  const word = os.label === 'macOS' ? 'Mac' : os.label;
  return host.name.toLowerCase().includes(word.toLowerCase()) ? null : word;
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
    const usable = places.filter((place) => !accountNeedsSignIn(place.account));
    const lead = usable.reduce<AccountPlace | undefined>(
      (best, place) => (best === undefined || usageAt(place) > usageAt(best) ? place : best),
      undefined,
    );
    return { key, lead: lead ?? (places[0] as AccountPlace), places };
  });
}

export function vendorHosts(hosts: readonly AccountHost[], vendor: AccountVendor): VendorRow[] {
  const hasRunnerHost = hosts.some(
    (host) => !isCoordinatorHost(host) && host.accounts[vendor] !== undefined,
  );
  return hosts.flatMap((host) => {
    const slot = host.accounts[vendor];
    if (slot === undefined) return [];
    if (hasRunnerHost && isCoordinatorHost(host) && slot.accounts.length === 0) {
      return [];
    }
    return [{ host, slot }];
  });
}

export type VendorRow = { host: AccountHost; slot: MachineVendorAccounts };

const usableOn = ({ slot }: VendorRow) =>
  slot.accounts.some((account) => !accountNeedsSignIn(account));

export const signedInRows = (rows: readonly VendorRow[]) =>
  rows.filter((row) => row.host.online && usableOn(row));

export function vendorSignInStatus(rows: readonly VendorRow[], t: TFunc): string {
  const signedIn = signedInRows(rows);
  const coordinator = signedIn.some(({ host }) => isCoordinatorHost(host));
  const runners = signedIn.filter(({ host }) => !isCoordinatorHost(host)).length;
  if (coordinator)
    return runners === 0
      ? t('已在 Cairn 服务器上登录')
      : t('已在 Cairn 服务器和 {n} 台执行机上登录', { n: runners });
  if (runners > 0) return t('已在 {n} 台执行机上登录', { n: runners });
  return rows.some((row) => !row.host.online && usableOn(row))
    ? t('已登录的执行机都离线')
    : t('未登录');
}

export function activeAccountOf(slot: MachineVendorAccounts): MachineAccountEntry | null {
  if (slot.activeAccountId === null) return null;
  return slot.accounts.find((account) => account.id === slot.activeAccountId) ?? null;
}

/** An account that waits on the owner: out of quota or needs sign-in. */
export const accountNeedsYou = (_host: AccountHost, account: MachineAccountEntry) =>
  account.state === 'limited' || accountNeedsSignIn(account);

/** A host's accounts can change only while it is online; a signed-out or expired account cannot be made current. */
export function pickBlocked(host: AccountHost, account: MachineAccountEntry): boolean {
  return !host.online || accountNeedsSignIn(account);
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
  seven_day_oauth_apps: 'OAuth 应用 · 每周',
  extra_usage: '额外用量',
  credit: '额度',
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
  if (durationMs === undefined && rawKey.endsWith(':primary')) return t('5 小时');
  if (durationMs === undefined && rawKey.endsWith(':secondary')) return t('每周');
  const fallback = WINDOW_LABELS[rawKey];
  return fallback === undefined ? null : t(fallback);
}

const VENDOR_WINDOW_WORDS: Record<string, string> = {
  'daily included usage': '每天',
  'weekly included usage': '每周',
  'monthly included usage': '每月',
  'included usage': '套餐额度',
  'pay-as-you-go': '按量付费',
};

function readableWindowName(name: string): string {
  if (/\s/.test(name.trim())) return name.trim();
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_:-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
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
  return MODEL_SCOPE_NAMES[raw.toLowerCase()] ?? readableWindowName(raw);
}

export function windowLabel(input: AccountWindowLike, t: TFunc): string {
  const win = typeof input === 'string' ? { name: input } : input;
  const rawKey = (win.id ?? win.name).trim();
  const directByKey = WINDOW_LABELS[rawKey];
  if (directByKey !== undefined) return t(directByKey);
  const directByName =
    WINDOW_LABELS[win.name] ?? VENDOR_WINDOW_WORDS[win.name.trim().toLowerCase()];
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
  return period ?? readableWindowName(win.name);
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
    case 'doubao':
      return id.includes('doubao');
  }
}
