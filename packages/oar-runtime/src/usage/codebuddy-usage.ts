import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type AccountUsageReadOptions,
  type AccountUsageSnapshot,
  type AvailableInstallation,
  type UtcInstant,
  utcInstantFromDate,
} from '@botiverse/oar';
import { resolveAcpSpawnCommand, terminateChildProcessTree } from '../harnesses/acp/platform.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const CN_BILLING_BASE_URL = 'https://copilot.tencent.com';
const INTL_BILLING_BASE_URL = 'https://www.codebuddy.ai';
const SUMMARY_PATH = '/billing/meter/get-user-resource-summary';
const PAID_PACKAGES_PATH = '/billing/meter/get-user-resource-paid-packages';
const ENTERPRISE_USAGE_PATH = '/billing/meter/get-enterprise-user-usage';

export interface CodebuddyInitializeAccount {
  readonly token?: string;
  readonly nickname?: string;
  readonly enterpriseId?: string;
  readonly domain?: string;
  readonly endpoint?: string;
  readonly isOversea?: boolean;
}

export interface CodebuddyUsageDeps {
  readonly queryAccount?: (
    command: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<CodebuddyInitializeAccount | null>;
  readonly fetchImpl?: typeof fetch;
}

interface CodebuddyResourcePackage {
  readonly PackageCode?: unknown;
  readonly CycleTotalCapacity?: unknown;
  readonly CycleRemainCapacity?: unknown;
  readonly CycleUsedCapacity?: unknown;
}

interface CodebuddyResourceSummaryData {
  readonly Packages?: readonly CodebuddyResourcePackage[];
  readonly TotalCredits?: unknown;
  readonly SubscriptionPackageCode?: unknown;
  readonly SubscriptionPackageName?: unknown;
  readonly IsPaidUser?: unknown;
}

interface CodebuddyPaidAccountRow {
  readonly PackageCode?: unknown;
  readonly DeductionStartTime?: unknown;
  readonly DeductionEndTime?: unknown;
}

interface CodebuddyPaidPackagesData {
  readonly Accounts?: readonly CodebuddyPaidAccountRow[];
}

interface CodebuddyEnterpriseUsageData {
  readonly limitNum?: unknown;
  readonly limit_num?: unknown;
  readonly credit?: unknown;
  readonly used_num?: unknown;
  readonly cycleResetTime?: unknown;
}

interface CodebuddyCycleBounds {
  readonly resetsAt?: UtcInstant;
  readonly durationMs?: number;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function asPositiveEpochMs(value: unknown): number | undefined {
  const num = asFiniteNumber(value);
  if (num > 0) return num;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function toUtcInstant(value: unknown): UtcInstant | undefined {
  const ms = asPositiveEpochMs(value);
  if (ms === undefined) return undefined;
  return utcInstantFromDate(new Date(ms)) ?? undefined;
}

function formatCreditBalance(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '');
}

function mergeEnv(overlay: AccountUsageReadOptions['env']): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === null) delete env[key];
    else if (value !== undefined) env[key] = value;
  }
  return env;
}

function hasApiKey(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'CODEBUDDY_API_KEY' && asNonEmptyString(value) !== undefined) {
      return true;
    }
  }
  return false;
}

export function resolveCodebuddyBillingBaseUrl(account: CodebuddyInitializeAccount): string {
  const endpoint = asNonEmptyString(account.endpoint);
  if (endpoint !== undefined) {
    try {
      const parsed = new URL(endpoint);
      if (parsed.protocol === 'https:') return parsed.origin;
    } catch (error) {
      console.warn(
        `[codebuddy-usage] ignoring invalid account endpoint URL: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const domain = asNonEmptyString(account.domain)?.toLowerCase();
  if (
    account.isOversea === true ||
    domain === 'codebuddy.ai' ||
    domain?.endsWith('.codebuddy.ai')
  ) {
    return INTL_BILLING_BASE_URL;
  }
  return CN_BILLING_BASE_URL;
}

function extractInitializeAccount(raw: unknown): CodebuddyInitializeAccount | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const token = asNonEmptyString(record.token) ?? asNonEmptyString(record.accessToken);
  const nickname =
    asNonEmptyString(record.nickname) ??
    asNonEmptyString(record.userNickname) ??
    asNonEmptyString(record.userName);
  const enterpriseId = asNonEmptyString(record.enterpriseId);
  const domain = asNonEmptyString(record.domain);
  const endpoint = asNonEmptyString(record.endpoint);
  const isOversea =
    record.isOversea === true ? true : record.isOversea === false ? false : undefined;
  return {
    ...(token !== undefined ? { token } : {}),
    ...(nickname !== undefined ? { nickname } : {}),
    ...(enterpriseId !== undefined ? { enterpriseId } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(isOversea !== undefined ? { isOversea } : {}),
  };
}

export async function queryCodebuddyInitializeAccount(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CodebuddyInitializeAccount | null> {
  const resolved = resolveAcpSpawnCommand(
    command,
    ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json'],
    { env },
  );
  if (resolved === null) {
    throw new Error('CodeBuddy executable could not be resolved');
  }
  const requestId = `cairn-cb-${randomUUID()}`;
  const child = spawn(resolved.command, [...resolved.args], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: resolved.shell,
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let exited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    return await new Promise<CodebuddyInitializeAccount | null>((resolve, reject) => {
      let settled = false;
      let buffer = '';
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      onAbort = () => finish(() => reject(new Error('CodeBuddy account query aborted')));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(
        () => finish(() => reject(new Error('CodeBuddy account query timed out'))),
        timeoutMs,
      );
      timer.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) return;
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('{')) {
            try {
              const message = JSON.parse(line) as {
                type?: unknown;
                response?: {
                  request_id?: unknown;
                  subtype?: unknown;
                  response?: { account?: unknown };
                };
              };
              if (
                message.type === 'control_response' &&
                message.response?.request_id === requestId
              ) {
                if (message.response.subtype === 'error') {
                  finish(() => reject(new Error('CodeBuddy initialize refused')));
                } else {
                  const account = message.response.response?.account;
                  if (account === null) {
                    finish(() => resolve(null));
                  } else {
                    const extracted = extractInitializeAccount(account);
                    if (extracted === null) {
                      finish(() => reject(new Error('CodeBuddy initialize gave no account state')));
                    } else {
                      finish(() => resolve(extracted));
                    }
                  }
                }
                return;
              }
            } catch {}
          }
          newline = buffer.indexOf('\n');
        }
      });

      child.once('error', () => finish(() => reject(new Error('CodeBuddy process failed'))));
      child.once('close', () => {
        exited = true;
        finish(() => reject(new Error('CodeBuddy exited before answering initialize')));
      });

      child.stdin?.write(
        `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })}\n`,
        () => {
          child.stdin?.end();
        },
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    if (!exited) {
      await terminateChildProcessTree(child, KILL_GRACE_MS, { isExited: () => exited }).catch(
        () => undefined,
      );
    }
  }
}

export function extractCodebuddyCycleBounds(
  data: CodebuddyPaidPackagesData | null | undefined,
  subscriptionPackageCode?: string,
): CodebuddyCycleBounds {
  const rows = Array.isArray(data?.Accounts) ? data.Accounts : [];
  if (rows.length === 0) return {};

  const targetCode = asNonEmptyString(subscriptionPackageCode);
  const candidates =
    targetCode !== undefined
      ? rows.filter((row) => asNonEmptyString(row.PackageCode) === targetCode)
      : [];
  const pool = candidates.length > 0 ? candidates : rows;

  let bestEndMs: number | undefined;
  let bestStartMs: number | undefined;
  for (const row of pool) {
    const endMs = asPositiveEpochMs(row.DeductionEndTime);
    if (endMs === undefined) continue;
    if (bestEndMs === undefined || endMs > bestEndMs) {
      bestEndMs = endMs;
      bestStartMs = asPositiveEpochMs(row.DeductionStartTime);
    }
  }
  if (bestEndMs === undefined) return {};
  const resetsAt = utcInstantFromDate(new Date(bestEndMs)) ?? undefined;
  const durationMs =
    bestStartMs !== undefined && bestEndMs > bestStartMs ? bestEndMs - bestStartMs : undefined;
  return {
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function parseCodebuddyResourceSummary(
  data: CodebuddyResourceSummaryData | null | undefined,
  extras?: {
    readonly displayName?: string;
    readonly resetsAt?: UtcInstant;
    readonly durationMs?: number;
  },
): AccountUsageSnapshot {
  const packages = Array.isArray(data?.Packages) ? data.Packages : [];
  let total = 0;
  let remain = 0;
  for (const pkg of packages) {
    const pkgTotal = asFiniteNumber(pkg.CycleTotalCapacity);
    const pkgRemain = asFiniteNumber(pkg.CycleRemainCapacity);
    if (pkgTotal > 0) total += pkgTotal;
    if (pkgRemain > 0) remain += pkgRemain;
  }

  const reportedBalance = asNonEmptyString(data?.TotalCredits);
  const balance = reportedBalance ?? formatCreditBalance(Math.max(0, remain));
  const used = Math.max(0, total - remain);
  const usedRatio = total > 0 ? Math.max(0, Math.min(1, used / total)) : 0;
  const rateLimited = total > 0 && remain <= 0;
  const plan =
    asNonEmptyString(data?.SubscriptionPackageName) ??
    asNonEmptyString(data?.SubscriptionPackageCode);
  const displayName = asNonEmptyString(extras?.displayName);

  const windows =
    total > 0
      ? [
          {
            id: 'credits',
            label: 'Credits',
            usedRatio,
            scope: { kind: 'account' as const },
            ...(extras?.resetsAt !== undefined ? { resetsAt: extras.resetsAt } : {}),
            ...(extras?.durationMs !== undefined ? { durationMs: extras.durationMs } : {}),
          },
        ]
      : [];

  return {
    kind: 'available',
    ...(plan !== undefined ? { plan } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    rateLimited,
    windows,
    credits: {
      available: remain > 0,
      balance,
    },
  };
}

export function parseCodebuddyEnterpriseUsage(
  data: CodebuddyEnterpriseUsageData | null | undefined,
  displayName?: string,
): AccountUsageSnapshot {
  const rawLimit =
    data?.limitNum !== undefined
      ? data.limitNum
      : data?.limit_num !== undefined
        ? data.limit_num
        : 0;
  const limit = asFiniteNumber(rawLimit);
  const name = asNonEmptyString(displayName);
  if (limit === -1) {
    return {
      kind: 'available',
      plan: 'enterprise',
      ...(name !== undefined ? { displayName: name } : {}),
      rateLimited: false,
      windows: [],
      credits: { available: true, unlimited: true },
    };
  }

  const rawUsed =
    data?.credit !== undefined ? data.credit : data?.used_num !== undefined ? data.used_num : 0;
  const used = Math.max(0, asFiniteNumber(rawUsed));
  const remain = Math.max(0, limit - used);
  const usedRatio = limit > 0 ? Math.max(0, Math.min(1, used / limit)) : 0;
  const resetsAt = toUtcInstant(data?.cycleResetTime);

  return {
    kind: 'available',
    plan: 'enterprise',
    ...(name !== undefined ? { displayName: name } : {}),
    rateLimited: limit > 0 && remain <= 0,
    windows:
      limit > 0
        ? [
            {
              id: 'credits',
              label: 'Credits',
              usedRatio,
              scope: { kind: 'account' as const },
              ...(resetsAt !== undefined ? { resetsAt } : {}),
            },
          ]
        : [],
    credits: {
      available: remain > 0,
      balance: formatCreditBalance(remain),
    },
  };
}

function buildBillingHeaders(
  account: CodebuddyInitializeAccount,
  token: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'Accept-Language': 'zh',
  };
  const domain = asNonEmptyString(account.domain);
  if (domain !== undefined) headers['X-Domain'] = domain;
  const enterpriseId = asNonEmptyString(account.enterpriseId);
  if (enterpriseId !== undefined) {
    headers['X-Enterprise-Id'] = enterpriseId;
    headers['X-Tenant-Id'] = enterpriseId;
  }
  return headers;
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<
  { ok: true; payload: { code?: unknown; data?: unknown } } | { ok: false; status: number }
> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  const payload = (await response.json()) as { code?: unknown; data?: unknown };
  return { ok: true, payload };
}

export async function readCodebuddyAccountUsage(
  installation: AvailableInstallation,
  options?: AccountUsageReadOptions,
  deps: CodebuddyUsageDeps = {},
): Promise<AccountUsageSnapshot> {
  if (installation.via !== 'executable') {
    return { kind: 'unsupported', reason: 'unsupported_installation' };
  }
  const env = mergeEnv(options?.env);
  if (hasApiKey(env)) {
    return { kind: 'unsupported', reason: 'unsupported_auth_mode' };
  }

  const timeoutMs =
    typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  deadline.unref?.();

  try {
    const queryAccount = deps.queryAccount ?? queryCodebuddyInitializeAccount;
    const account = await queryAccount(installation.command, env, timeoutMs, controller.signal);
    if (account === null) {
      return { kind: 'reauth_required', reason: 'not_authenticated' };
    }
    const token = asNonEmptyString(account.token);
    if (token === undefined) {
      return { kind: 'reauth_required', reason: 'credentials_missing' };
    }

    const fetchImpl = deps.fetchImpl ?? fetch;
    const baseUrl = resolveCodebuddyBillingBaseUrl(account);
    const headers = buildBillingHeaders(account, token);

    if (asNonEmptyString(account.enterpriseId) !== undefined) {
      const enterprise = await postJson(
        fetchImpl,
        `${baseUrl}${ENTERPRISE_USAGE_PATH}`,
        headers,
        {},
        controller.signal,
      );
      if (!enterprise.ok) {
        if (enterprise.status === 401 || enterprise.status === 403) {
          return { kind: 'reauth_required', reason: 'credentials_rejected' };
        }
        return { kind: 'unsupported', reason: 'quota_unavailable' };
      }
      if (enterprise.payload.code !== 0) {
        return { kind: 'unsupported', reason: 'quota_unavailable' };
      }
      return parseCodebuddyEnterpriseUsage(
        enterprise.payload.data as CodebuddyEnterpriseUsageData,
        account.nickname,
      );
    }

    const summary = await postJson(
      fetchImpl,
      `${baseUrl}${SUMMARY_PATH}`,
      headers,
      {},
      controller.signal,
    );
    if (!summary.ok) {
      if (summary.status === 401 || summary.status === 403) {
        return { kind: 'reauth_required', reason: 'credentials_rejected' };
      }
      return { kind: 'unsupported', reason: 'quota_unavailable' };
    }
    if (summary.payload.code !== 0 || summary.payload.data === undefined) {
      return { kind: 'unsupported', reason: 'quota_unavailable' };
    }

    const summaryData = summary.payload.data as CodebuddyResourceSummaryData;
    const subscriptionCode = asNonEmptyString(summaryData.SubscriptionPackageCode);
    let bounds: CodebuddyCycleBounds = {};
    if (subscriptionCode !== undefined) {
      try {
        const paid = await postJson(
          fetchImpl,
          `${baseUrl}${PAID_PACKAGES_PATH}`,
          headers,
          {
            PageNumber: 1,
            PageSize: 20,
            PackageCodes: [subscriptionCode],
            NeedRenewInfo: true,
          },
          controller.signal,
        );
        if (paid.ok && paid.payload.code === 0) {
          bounds = extractCodebuddyCycleBounds(
            paid.payload.data as CodebuddyPaidPackagesData,
            subscriptionCode,
          );
        }
      } catch (error) {
        console.warn(
          `[codebuddy-usage] failed to fetch paid package cycle bounds: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return parseCodebuddyResourceSummary(summaryData, {
      ...(account.nickname !== undefined ? { displayName: account.nickname } : {}),
      ...bounds,
    });
  } catch {
    return { kind: 'unsupported', reason: 'quota_unavailable' };
  } finally {
    clearTimeout(deadline);
  }
}
