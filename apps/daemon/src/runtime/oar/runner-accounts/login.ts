import { randomBytes } from 'node:crypto';
import type { AvailableInstallation, LoginResult } from '@cairn/oar-runtime';
import {
  type AccountEnvOptions,
  accountDirFor,
  antigravityOwnStoreDir,
  createAntigravityOwnStore,
  type DoubaoUsageDeps,
  ensureStandardCliPathsInEnv,
  probeAntigravityLocalEmail,
  type ScanLoginInteraction,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  accountIdentityKey,
  accountVendorSignsInOncePerRunner,
  type MachineAccountEntry,
  type MachineAccountLoginEventBody,
} from '@cairn/shared';
import { findAntigravityVerificationFailure } from './antigravity-verify.js';
import { runDoubaoWebQuotaLogin } from './doubao-web-login.js';
import { isAvailableInstallationSnapshot, withTimeout } from './probe.js';
import { isHostLogin, removeAccountDirInsideStore } from './storage.js';
import type {
  ActiveLoginEntry,
  HostLoginProbeResult,
  RunnerAccountRuntime,
  RunnerAccountVendor,
  StartRunnerLoginOptions,
  StoredAccountMeta,
  StoredVendorState,
} from './types.js';

export function cliMustOpenItsOwnBrowser(result: LoginResult): boolean {
  return result.kind === 'unsupported' && result.reason === 'browser_suppression_unavailable';
}

export interface LoginFlowContext {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly probeTimeoutMs: number;
  readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  readonly vendors: Record<RunnerAccountVendor, StoredVendorState>;
  readonly activeLogins: Map<string, ActiveLoginEntry>;
  readonly pendingSignOuts: Map<RunnerAccountVendor, Promise<unknown>>;
  readonly doubaoUsageDeps?: DoubaoUsageDeps;
  readonly doubaoWebPollIntervalMs?: number;
  accountEnvOptions(): AccountEnvOptions | undefined;
  accountCliEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string>;
  ensureAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    label?: string,
    known?: { readonly identity?: string; readonly plan?: string },
  ): StoredAccountMeta;
  listVendorAccounts(vendor: RunnerAccountVendor): StoredAccountMeta[];
  deleteAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    options?: { readonly everywhere?: boolean },
  ): Promise<boolean>;
  clearSuspension(vendor: RunnerAccountVendor, accountId: string): void;
  resetAccountProbeCache(vendor: RunnerAccountVendor, accountId: string): void;
  adoptAccountAsSystemLogin(vendor: RunnerAccountVendor, accountId: string): void;
  probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
  ): Promise<MachineAccountEntry>;
  probeHostLogin(
    vendor: RunnerAccountVendor,
    installation?: unknown,
    account?: { env: Record<string, string>; scopeKey: string },
  ): Promise<HostLoginProbeResult>;
  importHostLogin(vendor: RunnerAccountVendor): Promise<string | null>;
  cancelLogin(loginId: string): boolean;
  saveState(): void;
  notifyChange(): void;
  onAccountSignedIn?(vendor: RunnerAccountVendor, accountId: string): void;
  signedInTwinOf(
    vendor: RunnerAccountVendor,
    freshId: string,
    result: LoginResult,
    installation: unknown,
    prefetchedProbe?: HostLoginProbeResult,
  ): Promise<string | null>;
}

export async function startRunnerLogin(
  ctx: LoginFlowContext,
  opts: StartRunnerLoginOptions,
): Promise<void> {
  const { loginId, vendor, label, onEvent } = opts;
  await ctx.pendingSignOuts.get(vendor);
  const emit = async (ev: MachineAccountLoginEventBody): Promise<void> => {
    try {
      await onEvent(ev);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(
        `[runner-accounts] failed to emit login event (${vendor}/${loginId}/${ev.state}): ${detail}`,
      );
    }
  };

  const existingId = opts.accountId?.trim();
  const isFresh = existingId === undefined || existingId === '';
  if (!isFresh && ctx.vendors[vendor].accounts[existingId] === undefined) {
    await emit({
      loginId,
      vendor,
      state: 'failed',
      error: `Account ${existingId} not found for ${vendor}`,
    });
    return;
  }

  if (opts.mode === 'web_quota') {
    if (vendor !== 'doubao') {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `Web quota sign-in is not supported for ${vendor}`,
      });
      return;
    }
    const webAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
    await runDoubaoWebQuotaLogin(ctx, {
      loginId,
      targetAccountId: webAccountId,
      ...(label !== undefined ? { label } : {}),
      onEvent: emit,
    });
    return;
  }

  if (!isFresh && accountVendorSignsInOncePerRunner(vendor)) {
    const meta = ctx.vendors[vendor].accounts[existingId];
    const host = await ctx.probeHostLogin(vendor);
    if (
      meta !== undefined &&
      host.loggedIn &&
      (meta.system === true || isHostLogin(vendor, host.identity, meta))
    ) {
      ctx.clearSuspension(vendor, existingId);
      if (meta.system === true) {
        ctx.resetAccountProbeCache(vendor, existingId);
        ctx.notifyChange();
      } else {
        ctx.adoptAccountAsSystemLogin(vendor, existingId);
      }
      ctx.onAccountSignedIn?.(vendor, existingId);
      await emit({ loginId, vendor, state: 'completed', accountId: existingId });
      return;
    }
  }

  if (isFresh && opts.mode === 'import') {
    const imported = await ctx.importHostLogin(vendor);
    if (imported !== null) ctx.onAccountSignedIn?.(vendor, imported);
    await emit(
      imported === null
        ? {
            loginId,
            vendor,
            state: 'failed',
            error: `No signed-in ${ACCOUNT_VENDOR_NAMES[vendor]} login was found on this runner`,
          }
        : { loginId, vendor, state: 'completed', accountId: imported },
    );
    return;
  }

  if (
    isFresh &&
    accountVendorSignsInOncePerRunner(vendor) &&
    ctx.vendors[vendor].order.length > 0
  ) {
    if (opts.mode !== 'replace') {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `${ACCOUNT_VENDOR_NAMES[vendor]} keeps one sign-in per runner, and this runner already has it`,
      });
      return;
    }
    try {
      for (const meta of ctx.listVendorAccounts(vendor)) {
        await ctx.deleteAccount(vendor, meta.id);
      }
    } catch (err) {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  }

  const targetAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
  const cleanupFreshDir = () => {
    if (isFresh) {
      removeAccountDirInsideStore(ctx.home, vendor, targetAccountId);
    }
  };

  if (isFresh && vendor === 'antigravity') {
    createAntigravityOwnStore(ctx.home, targetAccountId, ctx.accountEnvOptions());
  }
  await emit({ loginId, vendor, state: 'starting' });

  const runtime = ctx.runtimes[vendor];
  if (typeof runtime.login !== 'function') {
    cleanupFreshDir();
    await emit({
      loginId,
      vendor,
      state: 'failed',
      error: `Runtime ${vendor} does not support interactive login`,
    });
    return;
  }

  ensureStandardCliPathsInEnv(process.env, { platform: ctx.platform });
  const startInstallFn = runtime.installation;
  const inst =
    typeof startInstallFn === 'function'
      ? await withTimeout(
          startInstallFn.call(runtime, { timeoutMs: ctx.probeTimeoutMs }),
          ctx.probeTimeoutMs,
          null,
        )
      : null;
  if (!isAvailableInstallationSnapshot(inst)) {
    cleanupFreshDir();
    await emit({
      loginId,
      vendor,
      state: 'failed',
      error: `${vendor} CLI is not installed on this runner`,
    });
    return;
  }

  const loginEnv = ctx.accountCliEnv(vendor, targetAccountId);

  const unfinished = [...ctx.activeLogins].filter(([, active]) => active.vendor === vendor);
  for (const [unfinishedId] of unfinished) ctx.cancelLogin(unfinishedId);
  await Promise.all(unfinished.map(([, active]) => active.ended));

  const controller = new AbortController();
  let endLogin = () => {};
  const ended = new Promise<void>((resolve) => {
    endLogin = resolve;
  });
  const entry: ActiveLoginEntry = { vendor, controller, ended };
  ctx.activeLogins.set(loginId, entry);

  let lastUrl: string | undefined;
  let lastUserCode: string | undefined;

  const interaction: ScanLoginInteraction = {
    signal: controller.signal,
    onScan: (qr) => {
      void emit({ loginId, vendor, state: 'scan', qr });
    },
    onEvent: (ev) => {
      if (ev.kind === 'auth_url') {
        lastUrl = ev.url;
        void emit({
          loginId,
          vendor,
          state: 'open-url',
          url: ev.url,
          ...(lastUserCode !== undefined ? { userCode: lastUserCode } : {}),
        });
      } else if (ev.kind === 'device_code') {
        lastUrl = ev.verificationUri;
        lastUserCode = ev.userCode;
        void emit({
          loginId,
          vendor,
          state: 'open-url',
          url: ev.verificationUri,
          userCode: ev.userCode,
        });
      }
    },
    prompt: (prompt) =>
      new Promise<string>((resolve, reject) => {
        if (controller.signal.aborted || prompt.signal?.aborted) {
          reject(new Error('Login cancelled'));
          return;
        }
        const onAbort = () => {
          entry.submitCode = undefined;
          entry.rejectCode = undefined;
          reject(new Error('Login cancelled'));
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        prompt.signal?.addEventListener('abort', onAbort, { once: true });
        entry.submitCode = (code: string) => {
          controller.signal.removeEventListener('abort', onAbort);
          prompt.signal?.removeEventListener('abort', onAbort);
          entry.submitCode = undefined;
          entry.rejectCode = undefined;
          resolve(code);
        };
        entry.rejectCode = (err: Error) => {
          controller.signal.removeEventListener('abort', onAbort);
          prompt.signal?.removeEventListener('abort', onAbort);
          entry.submitCode = undefined;
          entry.rejectCode = undefined;
          reject(err);
        };
        void emit({
          loginId,
          vendor,
          state: 'enter-code',
          ...(lastUrl !== undefined ? { url: lastUrl } : {}),
          ...(lastUserCode !== undefined ? { userCode: lastUserCode } : {}),
        });
      }),
  };

  try {
    const login = runtime.login;
    const signIn = (openBrowser: boolean) =>
      login.call(runtime, inst as AvailableInstallation, interaction, {
        env: loginEnv,
        openBrowser,
      });
    const quiet: LoginResult = await signIn(false);
    const result: LoginResult = cliMustOpenItsOwnBrowser(quiet) ? await signIn(true) : quiet;
    if (result.kind === 'logged_in') {
      ctx.resetAccountProbeCache(vendor, targetAccountId);
      let probed: HostLoginProbeResult | undefined;
      if (isFresh && vendor === 'antigravity') {
        const localEmail = probeAntigravityLocalEmail(loginEnv);
        probed =
          localEmail !== undefined
            ? {
                loggedIn: true,
                identity: localEmail,
                ...(result.account?.plan !== undefined ? { plan: result.account.plan } : {}),
              }
            : await ctx.probeHostLogin(vendor, inst, {
                env: loginEnv,
                scopeKey: `account:${targetAccountId}`,
              });
        const verification = findAntigravityVerificationFailure(
          antigravityOwnStoreDir(accountDirFor(ctx.home, vendor, targetAccountId)),
          probed.detail,
        );
        if (verification !== null) {
          cleanupFreshDir();
          await emit({
            loginId,
            vendor,
            state: 'failed',
            error: verification.message,
          });
          return;
        }
        const resolvedIdentity = result.account?.email?.trim() || probed.identity?.trim() || '';
        if (
          !probed.loggedIn &&
          resolvedIdentity === '' &&
          probed.reason !== 'auth status unsupported'
        ) {
          cleanupFreshDir();
          const detail = probed.detail?.trim() || probed.reason;
          const suffix = detail ? ` (${detail})` : '';
          await emit({
            loginId,
            vendor,
            state: 'failed',
            error: `Antigravity sign-in could not be verified${suffix}. Please try again.`,
          });
          return;
        }
      }
      const identity = result.account?.email?.trim() || probed?.identity?.trim() || undefined;
      const plan = result.account?.plan?.trim() || probed?.plan?.trim() || undefined;
      const named = identity !== undefined ? { identity: identity.slice(0, 200) } : {};
      const resolvedLabel =
        label?.trim() ||
        identity ||
        (accountVendorSignsInOncePerRunner(vendor) ? ACCOUNT_VENDOR_NAMES[vendor] : undefined);
      const twinId = isFresh
        ? await ctx.signedInTwinOf(vendor, targetAccountId, result, inst, probed)
        : null;
      if (twinId !== null) {
        cleanupFreshDir();
        ctx.onAccountSignedIn?.(vendor, twinId);
        await emit({ loginId, vendor, state: 'completed', accountId: twinId, ...named });
        return;
      }
      if (isFresh) {
        ctx.ensureAccount(vendor, targetAccountId, resolvedLabel, {
          ...named,
          ...(plan !== undefined ? { plan } : {}),
        });
      } else {
        const cur = ctx.vendors[vendor];
        const existing = cur.accounts[targetAccountId];
        if (existing !== undefined) {
          const {
            lastIdentity: _li,
            lastPlan: _lp,
            suspended: _suspended,
            ...withoutCachedMeta
          } = existing;
          const nextMeta: StoredAccountMeta = {
            ...withoutCachedMeta,
            ...(label !== undefined && label.trim() !== '' ? { label: label.trim() } : {}),
          };
          ctx.vendors[vendor] = {
            ...cur,
            accounts: { ...cur.accounts, [targetAccountId]: nextMeta },
          };
          ctx.saveState();
        }
        ctx.notifyChange();
      }
      ctx.onAccountSignedIn?.(vendor, targetAccountId);
      await emit({
        loginId,
        vendor,
        state: 'completed',
        accountId: targetAccountId,
        ...named,
      });
    } else if (result.kind === 'cancelled' || controller.signal.aborted) {
      cleanupFreshDir();
      await emit({ loginId, vendor, state: 'cancelled' });
    } else {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: result.detail ?? result.reason ?? 'Login failed',
      });
    }
  } catch (err) {
    cleanupFreshDir();
    if (controller.signal.aborted) {
      await emit({ loginId, vendor, state: 'cancelled' });
    } else {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    ctx.activeLogins.delete(loginId);
    endLogin();
  }
}

export async function findSignedInTwin(
  ctx: LoginFlowContext,
  vendor: RunnerAccountVendor,
  freshId: string,
  result: LoginResult,
  installation: unknown,
  prefetchedProbe?: HostLoginProbeResult,
): Promise<string | null> {
  let probed = prefetchedProbe;
  const probe = async (): Promise<HostLoginProbeResult> => {
    probed ??= await ctx.probeHostLogin(vendor, installation, {
      env: ctx.accountCliEnv(vendor, freshId),
      scopeKey: `account:${freshId}`,
    });
    return probed;
  };
  const signedIn = result.kind === 'logged_in' ? result.account : undefined;
  const identity = signedIn?.email?.trim() || (await probe()).identity;
  if (identity === undefined || identity.trim() === '') return null;
  const targetKey = accountIdentityKey({ id: '', identity, label: identity });
  for (const meta of ctx.listVendorAccounts(vendor)) {
    const known = meta.lastIdentity?.trim();
    if (known && accountIdentityKey({ id: meta.id, identity: known, label: known }) !== targetKey) {
      continue;
    }
    const entry = await ctx.probeAccount(vendor, meta, installation);
    if (entry.state !== 'signed-in' && entry.state !== 'limited') continue;
    const held = entry.identity ?? meta.lastIdentity ?? meta.label;
    if (
      accountIdentityKey({
        id: meta.id,
        identity: entry.identity ?? meta.lastIdentity,
        label: held,
      }) !== targetKey
    ) {
      continue;
    }
    const heldPlan = entry.plan ?? meta.lastPlan;
    const plan = signedIn?.plan?.trim() || (await probe()).plan;
    if (plan !== undefined && heldPlan !== undefined && plan !== heldPlan) continue;
    return meta.id;
  }
  return null;
}

export function deduplicateVendorAccountEntries(
  ctx: LoginFlowContext,
  vendor: RunnerAccountVendor,
  entries: readonly MachineAccountEntry[],
): readonly MachineAccountEntry[] {
  const cur = ctx.vendors[vendor];
  const groups = new Map<string, MachineAccountEntry[]>();
  for (const entry of entries) {
    if (entry.state !== 'signed-in' && entry.state !== 'limited') continue;
    const meta = cur.accounts[entry.id];
    if (meta === undefined) continue;
    const rawIdentity = entry.identity?.trim() || meta.lastIdentity?.trim();
    if (rawIdentity === undefined || rawIdentity === '') continue;
    const key = `${accountIdentityKey({ id: entry.id, identity: rawIdentity, label: entry.label })} ${entry.plan ?? meta.lastPlan ?? ''}`;
    const list = groups.get(key) ?? [];
    list.push(entry);
    groups.set(key, list);
  }
  const dropped = new Set<string>();
  const winnerFor = new Map<string, string>();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const winner = list.find((e) => cur.accounts[e.id]?.system === true) ?? list[0];
    if (winner === undefined) continue;
    for (const entry of list) {
      if (entry.id !== winner.id) {
        dropped.add(entry.id);
        winnerFor.set(entry.id, winner.id);
      }
    }
  }
  if (dropped.size === 0) return entries;
  const nextAccounts = { ...cur.accounts };
  for (const id of dropped) {
    delete nextAccounts[id];
    removeAccountDirInsideStore(ctx.home, vendor, id);
    ctx.resetAccountProbeCache(vendor, id);
  }
  const nextOrder = cur.order.filter((id) => !dropped.has(id));
  const remappedActive =
    cur.activeAccountId !== null && dropped.has(cur.activeAccountId)
      ? (winnerFor.get(cur.activeAccountId) ?? nextOrder[0] ?? null)
      : cur.activeAccountId;
  ctx.vendors[vendor] = {
    activeAccountId:
      remappedActive !== null && nextAccounts[remappedActive] !== undefined
        ? remappedActive
        : (nextOrder[0] ?? null),
    order: nextOrder,
    accounts: nextAccounts,
  };
  ctx.saveState();
  ctx.notifyChange();
  return entries.filter((entry) => !dropped.has(entry.id));
}
