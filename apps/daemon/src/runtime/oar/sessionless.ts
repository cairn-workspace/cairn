import {
  type AccountLimitReset,
  type AccountUsageReadOptions,
  type AccountUsageSnapshot,
  type AccountUsageWindow,
  type AuthStatus,
  type AuthStatusOptions,
  type AvailableInstallation,
  antigravityRuntime,
  type InstallationSnapshot,
  type LastAccount,
  type ListModelsOptions,
  type ListModelsResult,
  type LoginAccount,
  type ModelEntry,
  type RefusedSessionOptions,
  type Runtime,
  installedSessionCapabilities as readInstalledSessionCapabilities,
  type SessionCapabilityDeclaration,
  type UpdateCheck,
  type UpdateCheckOptions,
  type UpdateCheckUnavailableReason,
  type UpgradeOptions,
  type UpgradeResult,
  type VersionUnsupportedInstallation,
} from '@botiverse/oar';
import {
  checkSuggestedVersion,
  type SuggestedVersionAdvice,
} from '@botiverse/oar/suggested-versions';
import {
  isFreeModelMetadata,
  MACHINE_API_ROUTES,
  type ModelFreeMetadata,
  redactText,
} from '@cairn/shared';

/**
 * The subset of an OAR {@link Runtime} that AGY sessionless operations need.
 * Every facet is optional so a host can inject a runtime that lacks one and
 * receive an honest `unsupported` result instead of an opaque crash.
 */
export type SessionlessRuntime = Pick<
  Runtime,
  | 'installation'
  | 'sessionCapabilities'
  | 'refusedSessionOptions'
  | 'manualCompaction'
  | 'listModels'
  | 'authStatus'
  | 'accountUsage'
  | 'checkUpdate'
  | 'upgrade'
> &
  Partial<Pick<Runtime, 'id'>>;

export type SessionlessOperation =
  | 'installation'
  | 'installedSessionCapabilities'
  | 'listModels'
  | 'authStatus'
  | 'accountUsage'
  | 'checkUpdate'
  | 'upgrade';

/** The runtime does not expose the operation here, or its native capability refuses it. Never a guess. */
export interface SessionlessUnsupported {
  readonly kind: 'unsupported';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

/** The operation is exposed but could not complete. The reason is redacted and safe for operators. */
export interface SessionlessUnavailable {
  readonly kind: 'unavailable';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

export type SessionlessResult<T> =
  { readonly kind: 'ok'; readonly value: T } | SessionlessUnsupported | SessionlessUnavailable;

export interface InstallationSummary {
  readonly kind: 'available' | 'unsupported' | 'not_found';
  readonly via?: 'executable' | 'bundled';
  readonly version?: string;
  readonly command?: string;
  readonly shadowedCount?: number;
  readonly suggestedUpgrade?: SuggestedVersionAdvice;
  readonly code?: string;
  readonly reason?: string;
  readonly installedVersion?: string;
  readonly requiredVersion?: string;
}

export interface ModelSummary {
  readonly id: string;
  readonly displayName?: string;
  readonly default?: true;
  readonly disabledReason?: string;
  readonly effortLevels?: readonly string[];
  readonly defaultEffort?: string;
  readonly effortUnavailableReason?: string;
  readonly serviceTiers?: readonly string[];
  readonly free?: true;
  readonly provider?: string;
}

export interface AccountSummary {
  readonly credential?: LoginAccount['credential'];
  readonly metering?: LoginAccount['metering'];
  readonly email?: string;
  readonly displayName?: string;
  readonly plan?: string;
  readonly method?: string;
  readonly expiresAt?: string;
}

export type AuthStatusSummary =
  | { readonly kind: 'logged_in'; readonly account?: AccountSummary; readonly source: string }
  | {
      readonly kind: 'logged_out';
      readonly source: string;
      readonly detail?: string;
      readonly lastAccount?: AccountSummary;
    }
  | {
      readonly kind: 'unknown';
      readonly code?: 'version_unsupported';
      readonly installedVersion?: string;
      readonly requiredVersion?: string;
      readonly detail?: string;
      readonly source?: string;
      readonly configured?: readonly string[];
    };

export interface UsageWindowSummary {
  readonly label: string;
  readonly usedRatio: number;
  readonly resetsAt?: string;
  readonly id?: string;
  readonly durationMs?: number;
  readonly scope?:
    | { readonly kind: 'account' }
    | { readonly kind: 'model' | 'models'; readonly name: string };
}

export interface UsageCreditsSummary {
  readonly available: boolean;
  readonly unlimited?: boolean;
  readonly balance?: string;
}

export interface LimitResetSummary {
  readonly id: string;
  readonly status: AccountLimitReset['status'];
  readonly grantedAt?: string;
  readonly expiresAt?: string;
  readonly title?: string;
  readonly description?: string;
}

export type AccountUsageSummary =
  | {
      readonly kind: 'available';
      readonly plan?: string;
      readonly email?: string;
      readonly displayName?: string;
      readonly rateLimited: boolean;
      readonly windows: readonly UsageWindowSummary[];
      readonly credits?: UsageCreditsSummary;
      readonly limitResets?: {
        readonly available: number;
        readonly resets?: readonly LimitResetSummary[];
      };
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
      readonly lastAccount?: AccountSummary;
    }
  | {
      readonly kind: 'reauth_required';
      readonly reason?: string;
      readonly lastAccount?: AccountSummary;
    };

export type UpdateCheckSummary =
  | {
      readonly kind: 'ok';
      readonly installed: string;
      readonly latest: string;
      readonly updateAvailable: boolean;
      readonly channel?: string;
      readonly source: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UpdateCheckUnavailableReason;
      readonly detail?: string;
      readonly source?: string;
    };

export type UpgradeSummary =
  | {
      readonly kind: 'upgraded';
      readonly from: string;
      readonly to: string;
      readonly output: string;
    }
  | { readonly kind: 'current'; readonly version: string; readonly check: UpdateCheckSummary }
  | { readonly kind: 'unchanged'; readonly version: string; readonly output: string }
  | { readonly kind: 'failed'; readonly exitCode: number | null; readonly output: string };

/** Operator-facing AGY sessionless operations, redacted and honest about unsupported states. */
export interface AgySessionlessOperations {
  installation(): Promise<SessionlessResult<InstallationSummary>>;
  installedSessionCapabilities(): Promise<SessionlessResult<SessionCapabilityDeclaration>>;
  listModels(options?: ListModelsOptions): Promise<SessionlessResult<readonly ModelSummary[]>>;
  authStatus(options?: AuthStatusOptions): Promise<SessionlessResult<AuthStatusSummary>>;
  accountUsage(options?: AccountUsageReadOptions): Promise<SessionlessResult<AccountUsageSummary>>;
  checkUpdate(options?: UpdateCheckOptions): Promise<SessionlessResult<UpdateCheckSummary>>;
  upgrade(options?: UpgradeOptions): Promise<SessionlessResult<UpgradeSummary>>;
}

type SupportedAccountUsage = Exclude<AccountUsageSnapshot, { kind: 'unsupported' }>;
type SupportedUpgrade = Exclude<UpgradeResult, { kind: 'unsupported' }>;

type InstallationResolution =
  | { readonly kind: 'ok'; readonly installation: AvailableInstallation }
  | SessionlessUnsupported
  | SessionlessUnavailable;

type UpdateInstallationResolution =
  | {
      readonly kind: 'ok';
      readonly installation: AvailableInstallation | VersionUnsupportedInstallation;
    }
  | SessionlessUnsupported
  | SessionlessUnavailable;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const HOME_PATH_PATTERN =
  /(?<![A-Za-z0-9._-])(?:~[^\s"'`)]*|\/(?:Users|home|root)\/[^\s"'`)]*|[A-Za-z]:\\[^\s"'`)]*)/gu;

/** Redacts emails, home/auth paths, and any token shape the shared helpers recognise. */
function scrub(value: string): string {
  const withoutEmails = value.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
  const withoutPaths = withoutEmails.replace(HOME_PATH_PATTERN, '[REDACTED_PATH]');
  return redactText(withoutPaths);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function unsupportedFailure(
  operation: SessionlessOperation,
  code: string | undefined,
  reason: string,
): SessionlessUnsupported {
  return {
    kind: 'unsupported',
    operation,
    reason: scrub(reason),
    ...(code !== undefined ? { code } : {}),
  };
}

function unavailableFailure(
  operation: SessionlessOperation,
  code: string | undefined,
  reason: string,
): SessionlessUnavailable {
  return {
    kind: 'unavailable',
    operation,
    reason: scrub(reason),
    ...(code !== undefined ? { code } : {}),
  };
}

export function checkInstallationSuggestedVersion(
  runtimeId: string,
  snapshot: InstallationSnapshot,
): SuggestedVersionAdvice | null {
  if (snapshot.kind !== 'available') return null;
  if (!('version' in snapshot) || snapshot.version === undefined) return null;
  return checkSuggestedVersion(runtimeId, snapshot.version);
}

export function summarizeInstallation(
  snapshot: InstallationSnapshot,
  runtimeId = 'antigravity',
): InstallationSummary {
  if (snapshot.kind === 'available') {
    const suggestedUpgrade = checkInstallationSuggestedVersion(runtimeId, snapshot);
    return {
      kind: 'available',
      via: snapshot.via,
      ...('version' in snapshot && snapshot.version !== undefined
        ? { version: snapshot.version }
        : {}),
      ...('command' in snapshot && snapshot.command !== undefined
        ? { command: scrub(snapshot.command) }
        : {}),
      ...('shadowed' in snapshot && snapshot.shadowed !== undefined
        ? { shadowedCount: snapshot.shadowed.length }
        : {}),
      ...(suggestedUpgrade !== null ? { suggestedUpgrade } : {}),
    };
  }
  if (snapshot.kind === 'not_found') return { kind: 'not_found' };
  return {
    kind: 'unsupported',
    code: snapshot.code,
    reason: scrub(snapshot.reason),
    ...('installedVersion' in snapshot && snapshot.installedVersion !== undefined
      ? { installedVersion: snapshot.installedVersion }
      : {}),
    ...('requiredVersion' in snapshot && snapshot.requiredVersion !== undefined
      ? { requiredVersion: snapshot.requiredVersion }
      : {}),
  };
}

function scrubCapabilities(
  declaration: SessionCapabilityDeclaration,
): SessionCapabilityDeclaration {
  const refused = declaration.refusedSessionOptions;
  if (refused === undefined) return declaration;
  const redacted: Record<string, string> = {};
  for (const [option, reason] of Object.entries(refused)) {
    redacted[option] = scrub(reason);
  }
  return { ...declaration, refusedSessionOptions: redacted as RefusedSessionOptions };
}

function summarizeModel(model: ModelEntry): ModelSummary {
  return {
    id: model.id,
    ...(model.displayName !== undefined ? { displayName: scrub(model.displayName) } : {}),
    ...(model.default === true ? { default: true as const } : {}),
    ...(model.disabled !== undefined ? { disabledReason: scrub(model.disabled.reason) } : {}),
    ...(model.effortLevels !== undefined ? { effortLevels: [...model.effortLevels] } : {}),
    ...(model.defaultEffort !== undefined ? { defaultEffort: model.defaultEffort } : {}),
    ...(model.effortUnavailableReason !== undefined
      ? { effortUnavailableReason: scrub(model.effortUnavailableReason) }
      : {}),
    ...(model.serviceTiers !== undefined ? { serviceTiers: [...model.serviceTiers] } : {}),
    ...(isFreeModelMetadata(model as ModelFreeMetadata) ? { free: true as const } : {}),
    ...(model.provider !== undefined
      ? { provider: scrub(model.provider.displayName ?? model.provider.id) }
      : {}),
  };
}

function summarizeLoginAccount(account: LoginAccount): AccountSummary {
  return {
    ...(account.credential !== undefined ? { credential: account.credential } : {}),
    ...(account.metering !== undefined ? { metering: account.metering } : {}),
    ...(account.email !== undefined ? { email: scrub(account.email) } : {}),
    ...(account.plan !== undefined ? { plan: scrub(account.plan) } : {}),
    ...(account.method !== undefined ? { method: scrub(account.method) } : {}),
    ...(account.expiresAt !== undefined ? { expiresAt: account.expiresAt } : {}),
  };
}

function summarizeLastAccount(account: LastAccount): AccountSummary {
  return {
    ...(account.email !== undefined ? { email: scrub(account.email) } : {}),
    ...(account.displayName !== undefined ? { displayName: scrub(account.displayName) } : {}),
  };
}

function summarizeScope(
  scope: NonNullable<AccountUsageWindow['scope']>,
): UsageWindowSummary['scope'] {
  if (scope.kind === 'account') return { kind: 'account' };
  return { kind: scope.kind, name: scrub(scope.name) };
}

function summarizeWindow(window: AccountUsageWindow): UsageWindowSummary {
  return {
    label: scrub(window.label),
    usedRatio: window.usedRatio,
    ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
    ...(window.id !== undefined ? { id: window.id } : {}),
    ...(window.durationMs !== undefined ? { durationMs: window.durationMs } : {}),
    ...(window.scope !== undefined ? { scope: summarizeScope(window.scope) } : {}),
  };
}

function summarizeLimitReset(reset: AccountLimitReset): LimitResetSummary {
  return {
    id: reset.id,
    status: reset.status,
    ...(reset.grantedAt !== undefined ? { grantedAt: reset.grantedAt } : {}),
    ...(reset.expiresAt !== undefined ? { expiresAt: reset.expiresAt } : {}),
    ...(reset.title !== undefined ? { title: scrub(reset.title) } : {}),
    ...(reset.description !== undefined ? { description: scrub(reset.description) } : {}),
  };
}

function summarizeAccountUsage(snapshot: SupportedAccountUsage): AccountUsageSummary {
  switch (snapshot.kind) {
    case 'available':
      return {
        kind: 'available',
        ...(snapshot.plan !== undefined ? { plan: scrub(snapshot.plan) } : {}),
        ...(snapshot.email !== undefined ? { email: scrub(snapshot.email) } : {}),
        ...(snapshot.displayName !== undefined ? { displayName: scrub(snapshot.displayName) } : {}),
        rateLimited: snapshot.rateLimited,
        windows: snapshot.windows.map(summarizeWindow),
        ...(snapshot.credits !== undefined
          ? {
              credits: {
                available: snapshot.credits.available,
                ...(snapshot.credits.unlimited !== undefined
                  ? { unlimited: snapshot.credits.unlimited }
                  : {}),
                ...(snapshot.credits.balance !== undefined
                  ? { balance: scrub(snapshot.credits.balance) }
                  : {}),
              },
            }
          : {}),
        ...(snapshot.limitResets !== undefined
          ? {
              limitResets: {
                available: snapshot.limitResets.available,
                ...(snapshot.limitResets.resets !== undefined
                  ? { resets: snapshot.limitResets.resets.map(summarizeLimitReset) }
                  : {}),
              },
            }
          : {}),
      };
    case 'unavailable':
      return {
        kind: 'unavailable',
        reason: snapshot.reason,
        ...(snapshot.lastAccount !== undefined
          ? { lastAccount: summarizeLastAccount(snapshot.lastAccount) }
          : {}),
      };
    case 'reauth_required':
      return {
        kind: 'reauth_required',
        ...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
        ...(snapshot.lastAccount !== undefined
          ? { lastAccount: summarizeLastAccount(snapshot.lastAccount) }
          : {}),
      };
  }
}

function summarizeAuthStatus(status: AuthStatus): AuthStatusSummary {
  switch (status.kind) {
    case 'logged_in':
      return {
        kind: 'logged_in',
        source: scrub(status.source),
        ...(status.account !== undefined ? { account: summarizeLoginAccount(status.account) } : {}),
      };
    case 'logged_out':
      return {
        kind: 'logged_out',
        source: scrub(status.source),
        ...(status.detail !== undefined ? { detail: scrub(status.detail) } : {}),
        ...(status.lastAccount !== undefined
          ? { lastAccount: summarizeLastAccount(status.lastAccount) }
          : {}),
      };
    case 'unknown':
      return {
        kind: 'unknown',
        ...(status.code !== undefined ? { code: status.code } : {}),
        ...(status.installedVersion !== undefined
          ? { installedVersion: status.installedVersion }
          : {}),
        ...(status.requiredVersion !== undefined
          ? { requiredVersion: status.requiredVersion }
          : {}),
        ...(status.detail !== undefined ? { detail: scrub(status.detail) } : {}),
        ...(status.source !== undefined ? { source: scrub(status.source) } : {}),
        ...(status.configured !== undefined
          ? { configured: status.configured.map((entry) => scrub(entry)) }
          : {}),
      };
  }
}

function summarizeUpdateCheck(check: UpdateCheck): UpdateCheckSummary {
  if (check.kind === 'ok') {
    return {
      kind: 'ok',
      installed: check.installed,
      latest: check.latest,
      updateAvailable: check.updateAvailable,
      ...(check.channel !== undefined ? { channel: check.channel } : {}),
      source: scrub(check.source),
    };
  }
  return {
    kind: 'unavailable',
    reason: check.reason,
    ...(check.detail !== undefined ? { detail: scrub(check.detail) } : {}),
    ...(check.source !== undefined ? { source: scrub(check.source) } : {}),
  };
}

function summarizeUpgrade(result: SupportedUpgrade): UpgradeSummary {
  switch (result.kind) {
    case 'upgraded':
      return { kind: 'upgraded', from: result.from, to: result.to, output: scrub(result.output) };
    case 'current':
      return {
        kind: 'current',
        version: result.version,
        check: summarizeUpdateCheck(result.check),
      };
    case 'unchanged':
      return { kind: 'unchanged', version: result.version, output: scrub(result.output) };
    case 'failed':
      return { kind: 'failed', exitCode: result.exitCode, output: scrub(result.output) };
  }
}

async function resolveInstallation(
  runtime: SessionlessRuntime,
  operation: SessionlessOperation,
): Promise<InstallationResolution> {
  const probe = runtime.installation;
  if (probe === undefined) {
    return unsupportedFailure(
      operation,
      'capability_unavailable',
      'the antigravity runtime does not expose an installation probe',
    );
  }
  let snapshot: InstallationSnapshot;
  try {
    snapshot = await probe();
  } catch (error) {
    return unavailableFailure(
      operation,
      'probe_failed',
      `installation probe failed: ${messageOf(error)}`,
    );
  }
  if (snapshot.kind === 'available') return { kind: 'ok', installation: snapshot };
  if (snapshot.kind === 'not_found') {
    return unsupportedFailure(
      operation,
      'not_found',
      'antigravity is not installed or could not be found',
    );
  }
  return unsupportedFailure(operation, snapshot.code, snapshot.reason);
}

async function resolveUpdateInstallation(
  runtime: SessionlessRuntime,
  operation: SessionlessOperation,
): Promise<UpdateInstallationResolution> {
  const probe = runtime.installation;
  if (probe === undefined) {
    return unsupportedFailure(
      operation,
      'capability_unavailable',
      'the antigravity runtime does not expose an installation probe',
    );
  }
  let snapshot: InstallationSnapshot;
  try {
    snapshot = await probe();
  } catch (error) {
    return unavailableFailure(
      operation,
      'probe_failed',
      `installation probe failed: ${messageOf(error)}`,
    );
  }
  if (snapshot.kind === 'available') return { kind: 'ok', installation: snapshot };
  // Update operations accept a version-refused installation; nothing else can be updated.
  if (snapshot.kind === 'unsupported' && snapshot.code === 'version_unsupported') {
    return { kind: 'ok', installation: snapshot };
  }
  if (snapshot.kind === 'not_found') {
    return unsupportedFailure(
      operation,
      'not_found',
      'antigravity is not installed or could not be found',
    );
  }
  return unsupportedFailure(operation, snapshot.code, snapshot.reason);
}

/**
 * Cost-free factory: no probes, processes, or I/O run until one of the returned
 * operations is called.
 */
export function createAgySessionlessOperations(
  runtime: SessionlessRuntime = antigravityRuntime,
): AgySessionlessOperations {
  return {
    async installation() {
      const probe = runtime.installation;
      if (probe === undefined) {
        return unsupportedFailure(
          'installation',
          'capability_unavailable',
          'the antigravity runtime does not expose an installation probe',
        );
      }
      let snapshot: InstallationSnapshot;
      try {
        snapshot = await probe();
      } catch (error) {
        return unavailableFailure(
          'installation',
          'probe_failed',
          `installation probe failed: ${messageOf(error)}`,
        );
      }
      return { kind: 'ok', value: summarizeInstallation(snapshot, runtime.id ?? 'antigravity') };
    },

    async installedSessionCapabilities() {
      if (runtime.sessionCapabilities === undefined) {
        return unsupportedFailure(
          'installedSessionCapabilities',
          'capability_unavailable',
          'the antigravity runtime does not declare session capabilities',
        );
      }
      const resolved = await resolveInstallation(runtime, 'installedSessionCapabilities');
      if (resolved.kind !== 'ok') return resolved;
      try {
        const declaration = readInstalledSessionCapabilities(runtime, resolved.installation);
        return { kind: 'ok', value: scrubCapabilities(declaration) };
      } catch (error) {
        return unavailableFailure(
          'installedSessionCapabilities',
          'operation_failed',
          `reading session capabilities failed: ${messageOf(error)}`,
        );
      }
    },

    async listModels(options) {
      const listModels = runtime.listModels;
      if (listModels === undefined) {
        return unsupportedFailure(
          'listModels',
          'capability_unavailable',
          'the antigravity runtime does not expose model listing',
        );
      }
      const resolved = await resolveInstallation(runtime, 'listModels');
      if (resolved.kind !== 'ok') return resolved;
      let result: ListModelsResult;
      try {
        result = await listModels(resolved.installation, options);
      } catch (error) {
        return unavailableFailure(
          'listModels',
          'operation_failed',
          `model listing failed: ${messageOf(error)}`,
        );
      }
      if (result.kind === 'ok') return { kind: 'ok', value: result.models.map(summarizeModel) };
      if (result.kind === 'unauthenticated') {
        return unavailableFailure(
          'listModels',
          'unauthenticated',
          result.detail ?? 'the runtime refused to list models until it is authenticated',
        );
      }
      return unsupportedFailure(
        'listModels',
        result.code ?? 'capability_unavailable',
        result.reason,
      );
    },

    async authStatus(options) {
      const authStatus = runtime.authStatus;
      if (authStatus === undefined) {
        return unsupportedFailure(
          'authStatus',
          'capability_unavailable',
          'the antigravity runtime does not expose an auth status query',
        );
      }
      const resolved = await resolveInstallation(runtime, 'authStatus');
      if (resolved.kind !== 'ok') return resolved;
      let status: AuthStatus;
      try {
        status = await authStatus(resolved.installation, options);
      } catch (error) {
        return unavailableFailure(
          'authStatus',
          'operation_failed',
          `auth status query failed: ${messageOf(error)}`,
        );
      }
      return { kind: 'ok', value: summarizeAuthStatus(status) };
    },

    async accountUsage(options) {
      const accountUsage = runtime.accountUsage;
      if (accountUsage === undefined) {
        return unsupportedFailure(
          'accountUsage',
          'capability_unavailable',
          'the antigravity runtime does not expose account usage',
        );
      }
      const resolved = await resolveInstallation(runtime, 'accountUsage');
      if (resolved.kind !== 'ok') return resolved;
      let usage: AccountUsageSnapshot;
      try {
        usage = await accountUsage(resolved.installation, options);
      } catch (error) {
        return unavailableFailure(
          'accountUsage',
          'operation_failed',
          `account usage read failed: ${messageOf(error)}`,
        );
      }
      if (usage.kind === 'unsupported') {
        return unsupportedFailure(
          'accountUsage',
          usage.reason ?? 'capability_unavailable',
          usage.reason === undefined
            ? 'account usage is unsupported for this installation'
            : `account usage is unsupported: ${usage.reason}`,
        );
      }
      return { kind: 'ok', value: summarizeAccountUsage(usage) };
    },

    async checkUpdate(options) {
      const checkUpdate = runtime.checkUpdate;
      if (checkUpdate === undefined) {
        return unsupportedFailure(
          'checkUpdate',
          'capability_unavailable',
          'the antigravity runtime does not expose an update check',
        );
      }
      const resolved = await resolveUpdateInstallation(runtime, 'checkUpdate');
      if (resolved.kind !== 'ok') return resolved;
      let check: UpdateCheck;
      try {
        check = await checkUpdate(resolved.installation, options);
      } catch (error) {
        return unavailableFailure(
          'checkUpdate',
          'operation_failed',
          `update check failed: ${messageOf(error)}`,
        );
      }
      return { kind: 'ok', value: summarizeUpdateCheck(check) };
    },

    async upgrade(options) {
      const upgrade = runtime.upgrade;
      if (upgrade === undefined) {
        return unsupportedFailure(
          'upgrade',
          'capability_unavailable',
          'the antigravity runtime does not expose an upgrader',
        );
      }
      const resolved = await resolveUpdateInstallation(runtime, 'upgrade');
      if (resolved.kind !== 'ok') return resolved;
      let result: UpgradeResult;
      try {
        result = await upgrade(resolved.installation, options);
      } catch (error) {
        return unavailableFailure(
          'upgrade',
          'operation_failed',
          `upgrade failed: ${messageOf(error)}`,
        );
      }
      if (result.kind === 'unsupported') {
        return unsupportedFailure(
          'upgrade',
          result.reason,
          result.detail ?? 'the runtime cannot upgrade this installation through OAR',
        );
      }
      return { kind: 'ok', value: summarizeUpgrade(result) };
    },
  };
}

/** The default AGY implementation backed by the pinned OAR runtime. */
export const agySessionlessOperations = createAgySessionlessOperations();

/** The six redacted facets the server stores from a daemon report. */
export interface AgySessionlessInventorySnapshot {
  readonly installation: SessionlessResult<InstallationSummary>;
  readonly capabilities: SessionlessResult<SessionCapabilityDeclaration>;
  readonly models: SessionlessResult<readonly ModelSummary[]>;
  readonly auth: SessionlessResult<AuthStatusSummary>;
  readonly quota: SessionlessResult<AccountUsageSummary>;
  readonly update: SessionlessResult<UpdateCheckSummary>;
}

/** Collect every facet the server keeps; the operations already scrub their values. */
export async function collectAgySessionlessInventory(
  operations: AgySessionlessOperations = agySessionlessOperations,
): Promise<AgySessionlessInventorySnapshot> {
  const [installation, capabilities, models, auth, quota, update] = await Promise.all([
    operations.installation(),
    operations.installedSessionCapabilities(),
    operations.listModels(),
    operations.authStatus(),
    operations.accountUsage(),
    operations.checkUpdate(),
  ]);
  return { installation, capabilities, models, auth, quota, update };
}

export interface PushAntigravityInventoryOptions {
  /** Server origin the machine is enrolled with. */
  readonly serverUrl: string;
  /** Machine access token minted during enrollment. */
  readonly machineToken: string;
  readonly fetch?: typeof fetch;
  readonly operations?: AgySessionlessOperations;
}

/**
 * Read the redacted AGY sessionless snapshot and report it to the machine route.
 * The server re-validates and deep-redacts; this helper never sends raw emails,
 * paths, tokens, or credentials because the operations already scrub them.
 */
export async function pushAntigravityInventory(
  options: PushAntigravityInventoryOptions,
): Promise<void> {
  const inventory = await collectAgySessionlessInventory(options.operations);
  const endpoint = new URL(MACHINE_API_ROUTES.oarRuntimesAntigravity, options.serverUrl).toString();
  const response = await (options.fetch ?? globalThis.fetch)(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.machineToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(inventory),
  });
  if (!response.ok) {
    throw new Error(
      `pushing the AGY sessionless inventory failed: ${response.status} ${response.statusText}`.trim(),
    );
  }
}
