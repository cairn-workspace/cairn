import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AccountUsageReadOptions,
  type AccountUsageSnapshot,
  type AvailableInstallation,
  type UtcInstant,
  utcInstantFromDate,
} from '@botiverse/oar';

export const DOUBAO_WEB_LOGIN_URL = 'https://www.doubao.com/';
export const DOUBAO_SESSION_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'sid_guard',
] as const;
export const DOUBAO_SUMMARY_URL =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/';
export const DOUBAO_OVERVIEW_URL =
  'https://www.doubao.com/alice/commerce/sale/subscription/overview/';

const DEFAULT_TIMEOUT_MS = 15_000;
const AUTH_ERROR_CODES = new Set([401, 403, 10001, 10004, 20001]);
const AUTH_ERROR_PATTERN =
  /(?:not[_\s-]*logged[_\s-]*in|login[_\s-]*(?:required|expired)|unauth|session[_\s-]*expired|cookie|未登录|登录已过期|重新登录)/i;
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export interface DoubaoWebSession {
  readonly cookie: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
}

export interface DoubaoUsageDeps {
  readonly fetchImpl?: typeof fetch;
}

export function sanitizeDoubaoCookieHeader(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || hasControlChar(trimmed)) return null;
  const jar = new Map<string, string>();
  for (const part of trimmed.split(';')) {
    const piece = part.trim();
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim();
    if (name === '' || value === '') continue;
    jar.set(name, value);
  }
  const hasSession = DOUBAO_SESSION_COOKIE_NAMES.some((name) => (jar.get(name) ?? '') !== '');
  if (!hasSession) return null;
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function hasDoubaoSessionCookieHeader(raw: string): boolean {
  return sanitizeDoubaoCookieHeader(raw) !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function toUtcInstant(value: unknown): UtcInstant | undefined {
  const num = asFiniteNumber(value);
  if (num !== undefined && num > 0) {
    const ms = num < 1_000_000_000_000 ? num * 1000 : num;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return utcInstantFromDate(date) ?? undefined;
  }
  const str = asNonEmptyString(value);
  if (str !== undefined) {
    const ms = Date.parse(str);
    if (Number.isFinite(ms) && ms > 0) return utcInstantFromDate(new Date(ms)) ?? undefined;
  }
  return undefined;
}

export function resolveDoubaoWebSessionPath(
  env: Readonly<Record<string, string | null | undefined>> = process.env,
): string {
  const explicit = asNonEmptyString(env.DOUBAO_WEB_SESSION_FILE);
  if (explicit !== undefined) return explicit;
  const cairnHome = asNonEmptyString(env.CAIRN_HOME);
  if (cairnHome !== undefined) {
    return join(cairnHome, 'accounts', 'doubao', 'web-session.json');
  }
  const home = asNonEmptyString(env.HOME) ?? asNonEmptyString(env.USERPROFILE) ?? homedir();
  return join(home, '.cairn', 'accounts', 'doubao', 'web-session.json');
}

export function readDoubaoWebSession(
  sessionPath = resolveDoubaoWebSessionPath(),
): DoubaoWebSession | null {
  try {
    if (!existsSync(sessionPath)) return null;
    const parsed: unknown = JSON.parse(readFileSync(sessionPath, 'utf8'));
    if (!isRecord(parsed)) return null;
    const cookie = asNonEmptyString(parsed.cookie);
    if (cookie === undefined) return null;
    const updatedAt = asNonEmptyString(parsed.updatedAt) ?? new Date(0).toISOString();
    const expiresAt = asNonEmptyString(parsed.expiresAt);
    return {
      cookie,
      updatedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  } catch {
    return null;
  }
}

export function writeDoubaoWebSession(
  session: DoubaoWebSession,
  sessionPath = resolveDoubaoWebSessionPath(),
): void {
  const dir = dirname(sessionPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  const tmpPath = `${sessionPath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(session, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, sessionPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

export function clearDoubaoWebSession(sessionPath = resolveDoubaoWebSessionPath()): void {
  try {
    unlinkSync(sessionPath);
  } catch {}
}

interface ParsedPoolWindow {
  readonly id: string;
  readonly label: string;
  readonly durationMs?: number;
  readonly usedRatio: number;
  readonly scope: { readonly kind: 'account' };
  readonly resetsAt?: UtcInstant;
}

function inferDoubaoDurationMs(id: string, label: string): number | undefined {
  const text = `${id} ${label}`.toLowerCase();
  if (/(?:\b5\s*h\b|\b5h\b|five\s*hour|5\s*小时)/.test(text)) return 5 * 3_600_000;
  if (/(?:weekly|week|seven_day|\b7\s*d\b|7\s*天|周额度|每周)/.test(text)) return 7 * 86_400_000;
  if (/(?:\bday\b|daily|\b24\s*h\b|每日|每天|1\s*天)/.test(text)) return 86_400_000;
  if (/(?:monthly|month|\b30\s*d\b|\b30\s*days?\b|每月|月度|月额度|30\s*天)/.test(text)) {
    return 30 * 86_400_000;
  }
  return undefined;
}

function collectGroupEntries(rawGroup: unknown): readonly Record<string, unknown>[] {
  if (!isRecord(rawGroup)) return [];
  for (const nestedKey of ['window_limits', 'items', 'entitlements', 'quotas']) {
    const nested = rawGroup[nestedKey];
    if (Array.isArray(nested) && nested.length > 0) {
      return nested.filter(isRecord).map((child) => ({
        group_key: rawGroup.group_key ?? rawGroup.key ?? rawGroup.id,
        title: rawGroup.title ?? rawGroup.name ?? rawGroup.group_name,
        entitlement_count: rawGroup.entitlement_count,
        ...child,
      }));
    }
  }
  return [rawGroup];
}

function extractPoolsFromList(
  list: unknown,
  prefix: string,
  out: ParsedPoolWindow[],
  seen: Set<string>,
): void {
  if (!Array.isArray(list)) return;
  let index = 0;
  for (const group of list) {
    for (const entry of collectGroupEntries(group)) {
      const rawPercent =
        asFiniteNumber(entry.used_percent) ??
        asFiniteNumber(entry.usedPercent) ??
        asFiniteNumber(entry.percent);
      if (rawPercent === undefined) continue;
      index += 1;
      const clampedPercent = Math.max(0, Math.min(100, rawPercent));
      const usedRatio = Math.round((clampedPercent / 100) * 10_000) / 10_000;
      const rawId =
        asNonEmptyString(entry.group_key) ??
        asNonEmptyString(entry.quota_key) ??
        asNonEmptyString(entry.key) ??
        asNonEmptyString(entry.id) ??
        `${prefix}_${index}`;
      if (seen.has(rawId)) continue;
      seen.add(rawId);
      const baseLabel =
        asNonEmptyString(entry.title) ??
        asNonEmptyString(entry.quota_name) ??
        asNonEmptyString(entry.group_name) ??
        asNonEmptyString(entry.name) ??
        rawId;
      const count = asFiniteNumber(entry.entitlement_count);
      const label =
        count !== undefined && count > 1 ? `${baseLabel} (×${Math.round(count)})` : baseLabel;
      const resetsAt =
        toUtcInstant(entry.end_time) ??
        toUtcInstant(entry.reset_time) ??
        toUtcInstant(entry.expire_time);
      const durationMs = inferDoubaoDurationMs(rawId, label);
      out.push({
        id: rawId,
        label,
        ...(durationMs !== undefined ? { durationMs } : {}),
        usedRatio,
        scope: { kind: 'account' },
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }
}

function sectionGroups(data: unknown, sectionKey: string): unknown {
  if (!isRecord(data)) return undefined;
  const section = data[sectionKey];
  if (!isRecord(section)) return undefined;
  return section.window_limit_groups;
}

export function parseDoubaoQuotaResponse(
  summaryData: unknown,
  overviewData: unknown,
): AccountUsageSnapshot {
  const windows: ParsedPoolWindow[] = [];
  const seen = new Set<string>();

  extractPoolsFromList(
    sectionGroups(summaryData, 'window_limit_section'),
    'primary',
    windows,
    seen,
  );
  extractPoolsFromList(
    sectionGroups(summaryData, 'incentive_quota_section'),
    'incentive',
    windows,
    seen,
  );
  extractPoolsFromList(
    sectionGroups(summaryData, 'enterprise_window_limit_section'),
    'enterprise',
    windows,
    seen,
  );
  if (isRecord(overviewData)) {
    extractPoolsFromList(overviewData.package_entitlement_groups, 'package', windows, seen);
    extractPoolsFromList(
      overviewData.quota_package_entitlement_groups,
      'quota_package',
      windows,
      seen,
    );
  }

  if (windows.length === 0) {
    return { kind: 'unsupported', reason: 'quota_unavailable' };
  }

  const plan = windows[0]?.label;
  const rateLimited = windows.every((w) => w.usedRatio >= 1);

  return {
    kind: 'available',
    ...(plan !== undefined ? { plan } : {}),
    rateLimited,
    windows,
  };
}

interface JsonPostOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  readonly payload: Record<string, unknown>;
}

function createRateLimitError(status: number, headers: Headers): Error {
  const err = new Error(`Doubao quota request rate-limited (HTTP ${status})`) as Error & {
    status: number;
    headers: Headers;
  };
  err.status = status;
  err.headers = headers;
  return err;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status >= 500;
}

function createTransientHttpError(status: number): Error {
  const err = new Error(`Doubao quota request failed (HTTP ${status})`) as Error & {
    status: number;
  };
  err.status = status;
  return err;
}

async function postDoubaoJson(
  fetchImpl: typeof fetch,
  url: string,
  cookie: string,
  signal: AbortSignal,
): Promise<JsonPostOutcome> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      cookie,
      origin: 'https://www.doubao.com',
      referer: 'https://www.doubao.com/',
    },
    body: '{}',
    signal,
  });
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (isRecord(parsed)) payload = parsed;
  } catch {}
  return { ok: response.ok, status: response.status, headers: response.headers, payload };
}

function isAuthRejected(outcome: JsonPostOutcome): boolean {
  if (outcome.status === 401 || outcome.status === 403) return true;
  const code = asFiniteNumber(outcome.payload.code) ?? asFiniteNumber(outcome.payload.error_code);
  if (code !== undefined && code !== 0 && AUTH_ERROR_CODES.has(code)) return true;
  const message =
    asNonEmptyString(outcome.payload.msg) ??
    asNonEmptyString(outcome.payload.message) ??
    asNonEmptyString(outcome.payload.description);
  return (
    code !== undefined && code !== 0 && message !== undefined && AUTH_ERROR_PATTERN.test(message)
  );
}

export async function readDoubaoAccountUsage(
  _installation: AvailableInstallation,
  options?: AccountUsageReadOptions,
  deps?: DoubaoUsageDeps,
): Promise<AccountUsageSnapshot> {
  const mergedEnv: Record<string, string | null | undefined> = {
    ...process.env,
    ...(options?.env ?? {}),
  };
  const session = readDoubaoWebSession(resolveDoubaoWebSessionPath(mergedEnv));
  if (session === null) {
    return { kind: 'reauth_required', reason: 'credentials_missing' };
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const summary = await postDoubaoJson(
      fetchImpl,
      DOUBAO_SUMMARY_URL,
      session.cookie,
      controller.signal,
    );
    if (isAuthRejected(summary)) {
      return { kind: 'reauth_required', reason: 'credentials_rejected' };
    }
    if (summary.status === 429) {
      throw createRateLimitError(summary.status, summary.headers);
    }
    const summaryCode = asFiniteNumber(summary.payload.code);
    const summaryData =
      summary.ok && (summaryCode === undefined || summaryCode === 0) ? summary.payload.data : null;
    let transientStatus: number | undefined =
      summaryData === null && isTransientHttpStatus(summary.status) ? summary.status : undefined;

    let overviewData: unknown = null;
    try {
      const overview = await postDoubaoJson(
        fetchImpl,
        DOUBAO_OVERVIEW_URL,
        session.cookie,
        controller.signal,
      );
      if (isAuthRejected(overview) && summaryData === null) {
        return { kind: 'reauth_required', reason: 'credentials_rejected' };
      }
      if (overview.status === 429 && summaryData === null) {
        throw createRateLimitError(overview.status, overview.headers);
      }
      const overviewCode = asFiniteNumber(overview.payload.code);
      if (overview.ok && (overviewCode === undefined || overviewCode === 0)) {
        overviewData = overview.payload.data ?? null;
      } else if (transientStatus === undefined && isTransientHttpStatus(overview.status)) {
        transientStatus = overview.status;
      }
    } catch (overviewError) {
      if (summaryData === null) throw overviewError;
    }

    if (summaryData === null && overviewData === null) {
      if (transientStatus !== undefined) {
        throw createTransientHttpError(transientStatus);
      }
      return { kind: 'unsupported', reason: 'quota_unavailable' };
    }
    const parsed = parseDoubaoQuotaResponse(summaryData, overviewData);
    if (parsed.kind === 'unsupported' && transientStatus !== undefined) {
      throw createTransientHttpError(transientStatus);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}
