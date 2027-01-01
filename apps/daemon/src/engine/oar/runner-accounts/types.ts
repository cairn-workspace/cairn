import type { AvailableInstallation, Runtime } from '@cairn/oar-runtime';
import {
  claudeRuntime,
  type DoubaoUsageDeps,
  doubaoRuntime,
  type OpencodeAuthProbeResult,
  resolveOarHarnessRuntime,
  runtimeSecretEnvKeys,
} from '@cairn/oar-runtime';
import {
  type AccountLoginMode,
  type AccountSuspension,
  type MachineAccountLoginEventBody,
  type MachineAccountUsage,
  type MachineAccountUsageWindow,
  type ModelHolds,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
  type QuotaGroupHolds,
} from '@cairn/shared';
import type { ProviderCatalogCache } from '../provider-catalog-cache.js';
import type { SessionlessRuntime } from '../sessionless.js';

type AccountUsageFn = NonNullable<Runtime['accountUsage']>;

export type RunnerAccountRuntime = Omit<SessionlessRuntime, 'accountUsage'> &
  Partial<Pick<Runtime, 'login' | 'logout' | 'redeemLimitReset'>> & {
    readonly accountUsage?: (
      installation: Parameters<AccountUsageFn>[0],
      options?: Parameters<AccountUsageFn>[1],
      usageDeps?: DoubaoUsageDeps,
    ) => ReturnType<AccountUsageFn>;
  };

export function defaultRunnerAccountRuntime(vendor: RunnerAccountVendor): RunnerAccountRuntime {
  if (vendor === 'doubao') return doubaoRuntime;
  return resolveOarHarnessRuntime(vendor);
}

export const RUNNER_ACCOUNT_VENDORS: readonly OarRunnerAccountVendor[] = OAR_RUNNER_ACCOUNT_VENDORS;
export type RunnerAccountVendor = OarRunnerAccountVendor;

export const CLAUDE_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(claudeRuntime);
export const CODEBUDDY_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(
  resolveOarHarnessRuntime('codebuddy'),
);

export interface StoredAccountMeta {
  readonly id: string;
  readonly label: string;
  readonly paused: boolean;
  readonly limitedUntil?: number;
  readonly cooldownUntil?: number;
  readonly heldAt?: number;
  readonly groupHolds?: QuotaGroupHolds;
  readonly modelHolds?: ModelHolds;
  readonly lastIdentity?: string;
  readonly lastPlan?: string;
  readonly system?: true;
  readonly suspended?: AccountSuspension;
}

export interface StoredVendorState {
  readonly activeAccountId: string | null;
  readonly order: readonly string[];
  readonly accounts: Record<string, StoredAccountMeta>;
}

export interface PersistedAccountsFile {
  readonly version: 1;
  readonly vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>>;
}

export interface RunnerAccountsManagerOptions {
  readonly home: string;
  readonly hostHome?: string;
  readonly runtimes?: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>>;
  readonly probeOpencodeAuth?: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  readonly disableHostProbes?: boolean;
  readonly probeTimeoutMs?: number;
  readonly usageProbeTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly catalogCache?: ProviderCatalogCache;
  readonly doubaoUsageDeps?: DoubaoUsageDeps;
  readonly doubaoWebPollIntervalMs?: number;
}

export const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 45_000;
export const ACCOUNT_LOGOUT_TIMEOUT_MS = 60_000;
export const HOST_LOGIN_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000];

export interface UsageProbeOutcome {
  readonly ok: boolean;
  readonly errorCode?: 'rate_limited' | 'timeout' | 'probe_failed';
  readonly detail?: string;
}

export interface AccountChangeEvent {
  readonly kind: 'mutation' | 'retry' | 'progressive';
  readonly vendor?: RunnerAccountVendor;
}

export interface AccountSnapshotOptions {
  readonly forceRefresh?: boolean;
  readonly manualRefresh?: boolean;
  readonly vendors?: readonly RunnerAccountVendor[];
  readonly onUsageOutcome?: (outcome: UsageProbeOutcome) => void;
}

export interface ProbedUsageRecord {
  readonly fingerprint: string;
  readonly usage: MachineAccountUsage;
  readonly lastActiveProbeAt?: number;
  readonly lastObservedAt?: number;
  readonly observedWindows?: readonly MachineAccountUsageWindow[];
}

export type StateReason =
  | 'ok'
  | 'expired'
  | 'limited'
  | 'logged-out'
  | 'auth-rejected'
  | 'empty-models'
  | 'timeout'
  | 'network'
  | 'cli-crash'
  | 'no-cli'
  | 'unsupported'
  | 'suspended';

export interface StartRunnerLoginOptions {
  readonly loginId: string;
  readonly vendor: RunnerAccountVendor;
  readonly label?: string;
  readonly accountId?: string;
  readonly mode?: AccountLoginMode;
  readonly onEvent: (event: MachineAccountLoginEventBody) => void | Promise<void>;
}

export interface ActiveLoginEntry {
  readonly vendor: RunnerAccountVendor;
  readonly controller: AbortController;
  readonly ended: Promise<void>;
  submitCode?: (code: string) => void;
  rejectCode?: (err: Error) => void;
}

export interface HostLoginProbeResult {
  loggedIn: boolean;
  signedOut?: boolean;
  reason?: string;
  detail?: string;
  identity?: string;
  plan?: string;
  authRaw?: unknown;
}

export function isRunnerAccountVendor(vendor: string): vendor is RunnerAccountVendor {
  return (RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

export class AccountStillSignedInError extends Error {
  override readonly name = 'AccountStillSignedInError';
}
