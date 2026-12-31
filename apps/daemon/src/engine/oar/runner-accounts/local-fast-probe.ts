import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@cairn/oar-runtime';
import {
  antigravityLocalCredentialPaths,
  type CodebuddyInitializeAccount,
  probeAntigravityLocalEmail,
  probeClaudeLocalAuth,
  probeCodebuddyLocalAuth,
  probeCodexLocalAuth,
  queryCodebuddyInitializeAccount,
} from '@cairn/oar-runtime';
import {
  accountVendorSignsInOncePerRunner,
  type MachineAccountEntry,
  type MachineVendorAccounts,
} from '@cairn/shared';
import { computeBinaryFingerprint, type ProviderCatalogCache } from '../provider-catalog-cache.js';
import {
  computeCredentialFingerprint,
  type HostDiscoveryCacheEntry,
  isFreshCachedSignedOut,
  loadHostDiscoveryCache,
  readFreshCachedHostLogin,
  saveHostDiscoveryCache,
} from './host-discovery-cache.js';
import { devinCredentialsPathForEnv, probeDevinLocalAuth } from './probe.js';
import { baseVendorProbeEnv } from './storage.js';
import {
  defaultRunnerAccountRuntime,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from './types.js';

export interface LocalFastVendorProbe {
  readonly loggedIn: boolean;
  readonly identity?: string;
  readonly plan?: string;
  readonly fingerprintPaths: readonly string[];
}

function existingPaths(paths: readonly string[]): string[] {
  return paths.filter((p) => existsSync(p));
}

export function localCredentialPathsForVendor(
  vendor: RunnerAccountVendor,
  probeEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const home = probeEnv.HOME?.trim() || probeEnv.USERPROFILE?.trim() || homedir();
  switch (vendor) {
    case 'codex':
      return probeCodexLocalAuth(probeEnv, platform).fingerprintPaths;
    case 'claude':
      return probeClaudeLocalAuth(probeEnv).fingerprintPaths;
    case 'codebuddy':
      return probeCodebuddyLocalAuth(probeEnv).fingerprintPaths;
    case 'devin':
      try {
        return existingPaths([devinCredentialsPathForEnv(probeEnv)]);
      } catch {
        return [];
      }
    case 'antigravity':
      return antigravityLocalCredentialPaths(probeEnv);
    case 'opencode': {
      const dataDir = join(
        probeEnv.XDG_DATA_HOME?.trim() || join(home, '.local', 'share'),
        'opencode',
      );
      return existingPaths([join(dataDir, 'auth.json'), join(dataDir, 'opencode.db')]);
    }
    default:
      return [];
  }
}

export function probeLocalHostLoginFast(
  vendor: RunnerAccountVendor,
  probeEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): LocalFastVendorProbe | null {
  if (vendor === 'codex') {
    const res = probeCodexLocalAuth(probeEnv, platform);
    if (!res.loggedIn) return null;
    return {
      loggedIn: true,
      ...(res.email !== undefined ? { identity: res.email } : {}),
      ...(res.plan !== undefined ? { plan: res.plan } : {}),
      fingerprintPaths: res.fingerprintPaths,
    };
  }
  if (vendor === 'claude') {
    const res = probeClaudeLocalAuth(probeEnv);
    if (!res.loggedIn) return null;
    return {
      loggedIn: true,
      ...(res.email !== undefined || res.displayName !== undefined
        ? { identity: res.email ?? res.displayName }
        : {}),
      fingerprintPaths: res.fingerprintPaths,
    };
  }
  if (vendor === 'codebuddy') {
    const res = probeCodebuddyLocalAuth(probeEnv);
    if (!res.loggedIn) return null;
    return {
      loggedIn: true,
      fingerprintPaths: res.fingerprintPaths,
    };
  }
  if (vendor === 'devin') {
    try {
      const auth = probeDevinLocalAuth(probeEnv);
      if (auth.kind !== 'logged_in') return null;
      return {
        loggedIn: true,
        fingerprintPaths: existingPaths([devinCredentialsPathForEnv(probeEnv)]),
      };
    } catch {
      return null;
    }
  }
  if (vendor === 'antigravity') {
    const paths = localCredentialPathsForVendor('antigravity', probeEnv, platform);
    if (paths.length === 0) return null;
    const email = probeAntigravityLocalEmail(probeEnv, { platform });
    if (email === undefined) return null;
    return {
      loggedIn: true,
      identity: email,
      fingerprintPaths: paths,
    };
  }
  return null;
}

export type CodebuddyAccountProbeResult =
  | { readonly kind: 'logged_in'; readonly account: CodebuddyInitializeAccount }
  | { readonly kind: 'logged_out' }
  | { readonly kind: 'unknown'; readonly reason: string };

export function probeCodebuddyAccountWithTimeout(
  command: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<CodebuddyAccountProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return queryCodebuddyInitializeAccount(command, env, timeoutMs, controller.signal)
    .then(
      (account): CodebuddyAccountProbeResult =>
        account === null ? { kind: 'logged_out' } : { kind: 'logged_in', account },
    )
    .catch(
      (error: unknown): CodebuddyAccountProbeResult => ({
        kind: 'unknown',
        reason:
          error instanceof Error && error.message.trim() !== ''
            ? error.message
            : 'CodeBuddy account query failed',
      }),
    )
    .finally(() => clearTimeout(timer));
}

export function defaultHostProbeHooks(
  runtimes: Pick<Record<RunnerAccountVendor, RunnerAccountRuntime>, 'codebuddy' | 'doubao'>,
): {
  probeCodebuddyAccount?: typeof probeCodebuddyAccountWithTimeout;
  deferSlowDoubao?: boolean;
} {
  return {
    ...(runtimes.codebuddy === defaultRunnerAccountRuntime('codebuddy')
      ? { probeCodebuddyAccount: probeCodebuddyAccountWithTimeout }
      : {}),
    ...(runtimes.doubao !== defaultRunnerAccountRuntime('doubao')
      ? { deferSlowDoubao: false }
      : {}),
  };
}

export function recordSignedOutInCache(params: {
  readonly diskCache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>;
  readonly vendor: RunnerAccountVendor;
  readonly platform: NodeJS.Platform;
  readonly fallbackFingerprint?: string;
}): boolean {
  const probeEnv = baseVendorProbeEnv(params.vendor, process.env, params.platform);
  const fingerprint =
    computeCredentialFingerprint(
      localCredentialPathsForVendor(params.vendor, probeEnv, params.platform),
    ) ?? params.fallbackFingerprint;
  if (fingerprint === undefined) {
    if (params.vendor in params.diskCache) {
      delete params.diskCache[params.vendor];
      return true;
    }
    return false;
  }
  const prev = params.diskCache[params.vendor];
  if (prev?.loggedIn === false && prev.fingerprint === fingerprint) return false;
  params.diskCache[params.vendor] = { loggedIn: false, fingerprint, cachedAt: Date.now() };
  return true;
}

export function createHostDiscoveryCacheWriter(params: {
  readonly cachePath: string;
  readonly disableHostProbes: boolean;
  readonly platform: NodeJS.Platform;
}) {
  const diskCache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>> =
    !params.disableHostProbes ? loadHostDiscoveryCache(params.cachePath) : {};
  let dirty = false;
  const persistConfirmed = (
    vendor: RunnerAccountVendor,
    identity: string | undefined,
    plan?: string,
    fingerprintPaths?: readonly string[],
    fallbackFingerprint?: string,
  ) => {
    if (params.disableHostProbes) return;
    const probeEnv = baseVendorProbeEnv(vendor, process.env, params.platform);
    const fingerprint =
      computeCredentialFingerprint(
        fingerprintPaths ?? localCredentialPathsForVendor(vendor, probeEnv, params.platform),
      ) ??
      fallbackFingerprint ??
      'cli';
    const prev = diskCache[vendor];
    if (prev?.loggedIn === true && prev.identity === identity && prev.fingerprint === fingerprint) {
      return;
    }
    diskCache[vendor] = { loggedIn: true, identity, plan, fingerprint, cachedAt: Date.now() };
    dirty = true;
  };
  const persistSignedOut = (
    vendor: RunnerAccountVendor,
    seenOut: boolean,
    fallbackFingerprint?: string,
  ) => {
    if (params.disableHostProbes || !seenOut) return;
    if (
      recordSignedOutInCache({
        diskCache,
        vendor,
        platform: params.platform,
        fallbackFingerprint,
      })
    ) {
      dirty = true;
    }
  };
  const flush = () => {
    if (!dirty) return;
    saveHostDiscoveryCache(params.cachePath, diskCache);
    dirty = false;
  };
  return { diskCache, persistConfirmed, persistSignedOut, flush };
}

export function hasFreshWarmHostLoginCache(params: {
  readonly platform: NodeJS.Platform;
  readonly diskCache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>;
  readonly vendor: RunnerAccountVendor;
  readonly fallbackFingerprint?: string;
}): boolean {
  const probeEnv = baseVendorProbeEnv(params.vendor, process.env, params.platform);
  const localPaths = localCredentialPathsForVendor(params.vendor, probeEnv, params.platform);
  const fp = computeCredentialFingerprint(localPaths) ?? params.fallbackFingerprint;
  if (fp === undefined) return false;
  if (isFreshCachedSignedOut(params.diskCache, params.vendor, fp)) return true;
  return readFreshCachedHostLogin(params.diskCache, params.vendor, fp) !== undefined;
}

export function hydrateFastHostLogins(params: {
  readonly platform: NodeJS.Platform;
  readonly diskCache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>;
  readonly hostLogins: Map<RunnerAccountVendor, { identity?: string }>;
  readonly fallbackFingerprints?: ReadonlyMap<RunnerAccountVendor, string>;
  readonly getVendorOrderLength: (vendor: RunnerAccountVendor) => number;
  readonly getActiveAccountId: (vendor: RunnerAccountVendor) => string | null;
  readonly canSignIn: (vendor: RunnerAccountVendor) => boolean;
  readonly persistConfirmed: (
    vendor: RunnerAccountVendor,
    identity: string | undefined,
    plan?: string,
    fingerprintPaths?: readonly string[],
    fallbackFingerprint?: string,
  ) => void;
  readonly onVendorSnapshot?: (vendor: RunnerAccountVendor, data: MachineVendorAccounts) => void;
}): void {
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    if (!accountVendorSignsInOncePerRunner(vendor)) continue;
    if (params.getVendorOrderLength(vendor) > 0) continue;
    const probeEnv = baseVendorProbeEnv(vendor, process.env, params.platform);
    const localPaths = localCredentialPathsForVendor(vendor, probeEnv, params.platform);
    const fp = computeCredentialFingerprint(localPaths) ?? params.fallbackFingerprints?.get(vendor);
    if (isFreshCachedSignedOut(params.diskCache, vendor, fp)) continue;
    const cached = readFreshCachedHostLogin(params.diskCache, vendor, fp);
    if (cached !== undefined && !params.hostLogins.has(vendor)) {
      params.hostLogins.set(
        vendor,
        cached.identity !== undefined ? { identity: cached.identity } : {},
      );
      params.onVendorSnapshot?.(vendor, {
        activeAccountId: params.getActiveAccountId(vendor),
        accounts: [],
        canSignIn: params.canSignIn(vendor),
        detected: cached.identity !== undefined ? { identity: cached.identity } : {},
      });
    }
    const fast = probeLocalHostLoginFast(vendor, probeEnv, params.platform);
    if (fast?.loggedIn) {
      const prev = params.hostLogins.get(vendor);
      const identity = fast.identity ?? prev?.identity;
      params.hostLogins.set(vendor, identity !== undefined ? { identity } : {});
      params.persistConfirmed(vendor, identity, fast.plan, fast.fingerprintPaths);
      params.onVendorSnapshot?.(vendor, {
        activeAccountId: params.getActiveAccountId(vendor),
        accounts: [],
        canSignIn: params.canSignIn(vendor),
        detected: identity !== undefined ? { identity } : {},
      });
    }
  }
}

export function deferSlowVendorProbe(params: {
  readonly vendor: RunnerAccountVendor;
  readonly known: { identity?: string } | null;
  readonly activeAccountId: string | null;
  readonly canSignIn: boolean;
  readonly detect: () => Promise<{ identity?: string } | null>;
  readonly persist: (identity: string | undefined) => void;
  readonly onVendorSnapshot?: (vendor: RunnerAccountVendor, data: MachineVendorAccounts) => void;
  readonly notifyChange: () => void;
}): MachineVendorAccounts {
  const slotFor = (login: { identity?: string } | null): MachineVendorAccounts => ({
    activeAccountId: params.activeAccountId,
    accounts: [],
    canSignIn: params.canSignIn,
    ...(login !== null
      ? { detected: login.identity !== undefined ? { identity: login.identity } : {} }
      : {}),
  });
  void params.detect().then((found) => {
    if (found !== null) params.persist(found.identity);
    if ((found === null) === (params.known === null) && found?.identity === params.known?.identity)
      return;
    params.onVendorSnapshot?.(params.vendor, slotFor(found));
    params.notifyChange();
  });
  const vendorData = slotFor(params.known);
  params.onVendorSnapshot?.(params.vendor, vendorData);
  return vendorData;
}

export function emitPostImportVendorSnapshot(
  ctx: {
    readonly vendors: Record<RunnerAccountVendor, StoredVendorState>;
    readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
    readonly onVendorSnapshot?: (vendor: RunnerAccountVendor, data: MachineVendorAccounts) => void;
  },
  vendor: RunnerAccountVendor,
  signedInId: string,
): void {
  const cur = ctx.vendors[vendor];
  const accounts: MachineAccountEntry[] = cur.order
    .map((id) => cur.accounts[id])
    .filter((m): m is StoredAccountMeta => m !== undefined)
    .map((m) => ({
      id: m.id,
      label: m.label,
      paused: m.paused,
      state: m.id === signedInId ? 'signed-in' : 'unknown',
      ...(m.system === true ? { hostLogin: true } : {}),
    }));
  ctx.onVendorSnapshot?.(vendor, {
    activeAccountId: cur.activeAccountId,
    accounts,
    canSignIn: typeof ctx.runtimes[vendor].login === 'function',
  });
}

export interface HydratedCatalogInstall {
  readonly installation: AvailableInstallation;
  readonly fingerprint: string;
}

export function resolveHydratedCatalogInstallations(
  catalogCache: ProviderCatalogCache | undefined,
): Map<RunnerAccountVendor, HydratedCatalogInstall> {
  const out = new Map<RunnerAccountVendor, HydratedCatalogInstall>();
  if (catalogCache === undefined) return out;
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    const stored = catalogCache.getEntry(vendor);
    if (stored === undefined || stored.entry.installState !== 'available') continue;
    const fp = computeBinaryFingerprint(stored.command, stored.entry.version);
    if (fp === undefined || fp !== stored.fingerprint) continue;
    out.set(vendor, {
      installation: {
        kind: 'available',
        via: 'executable',
        command: stored.command,
        ...(stored.entry.version !== undefined ? { version: stored.entry.version } : {}),
      },
      fingerprint: fp,
    });
  }
  return out;
}
