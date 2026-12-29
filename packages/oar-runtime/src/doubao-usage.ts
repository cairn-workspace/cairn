import { randomBytes } from 'node:crypto';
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

export const DOUBAO_QR_GET_URL = 'https://accounts.doubao.com/passport/web/get_qrcode/';
export const DOUBAO_QR_CHECK_URL = 'https://accounts.doubao.com/passport/web/check_qrconnect/';
export const DOUBAO_SUMMARY_URL =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/';
export const DOUBAO_OVERVIEW_URL =
  'https://www.doubao.com/alice/commerce/sale/subscription/overview/';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_QR_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_QR_POLL_INTERVAL_MS = 2_000;
const DATA_URL_PREFIX = /^data:image\/[a-zA-Z0-9.+-]+;base64,/;
const AUTH_ERROR_CODES = new Set([401, 403, 10001, 10004, 20001]);
const AUTH_ERROR_PATTERN =
  /(?:not[_\s-]*logged[_\s-]*in|login[_\s-]*(?:required|expired)|unauth|session[_\s-]*expired|cookie|未登录|登录已过期|重新登录)/i;

export interface DoubaoWebSession {
  readonly cookie: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
}

export interface DoubaoUsageDeps {
  readonly fetchImpl?: typeof fetch;
}

export interface DoubaoWebQrLoginOptions {
  readonly env?: Readonly<Record<string, string | null | undefined>>;
  readonly sessionPath?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly onScan?: (qrPngBase64: string) => void;
  readonly onStatus?: (status: 'new' | 'scanned' | 'confirmed') => void;
}

export type DoubaoWebQrLoginResult =
  | { readonly kind: 'logged_in'; readonly sessionPath: string }
  | { readonly kind: 'cancelled' }
  | {
      readonly kind: 'failed';
      readonly reason: 'timed_out' | 'expired' | 'refused' | 'request_failed';
      readonly detail: string;
    };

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
  const tmpPath = join(dir, `.web-session.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(session, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {}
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
  readonly name: string;
  readonly label: string;
  readonly durationMs?: number;
  readonly usedRatio: number;
  readonly scope: { readonly kind: 'account' };
  readonly resetsAt?: UtcInstant;
}

function inferDoubaoWindowDurationMs(
  entry: Record<string, unknown>,
  rawId: string,
  label: string,
): number | undefined {
  const rawMs = asFiniteNumber(entry.durationMs ?? entry.duration_ms);
  if (rawMs !== undefined && rawMs > 0) return Math.round(rawMs);
  const rawSec = asFiniteNumber(entry.window_seconds ?? entry.duration_seconds ?? entry.window_sec);
  if (rawSec !== undefined && rawSec > 0) return Math.round(rawSec * 1000);
  const text = `${rawId} ${label}`.toLowerCase();
  const hourMatch = /(?:^|\D)(\d{1,6})\s{0,4}(?:小时|h(?:our)?s?\b)/i.exec(text);
  if (hourMatch !== null) {
    const hours = Number(hourMatch[1]);
    if (Number.isFinite(hours) && hours > 0) return hours * 3_600_000;
  }
  const dayMatch = /(?:^|\D)(\d{1,6})\s{0,4}(?:天|日|d(?:ay)?s?\b)/i.exec(text);
  if (dayMatch !== null) {
    const days = Number(dayMatch[1]);
    if (Number.isFinite(days) && days > 0) return days * 86_400_000;
  }
  if (/每月|月度|monthly|\bmonth\b/.test(text)) return 30 * 86_400_000;
  if (/每周|周度|weekly|\bweek\b/.test(text)) return 7 * 86_400_000;
  if (/每日|每天|日度|daily|\bday\b/.test(text)) return 86_400_000;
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
      const durationMs = inferDoubaoWindowDurationMs(entry, rawId, label);
      out.push({
        id: rawId,
        name: label,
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
  readonly payload: Record<string, unknown>;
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
  return { ok: response.ok, status: response.status, payload };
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
    const summaryCode = asFiniteNumber(summary.payload.code);
    const summaryData =
      summary.ok && (summaryCode === undefined || summaryCode === 0) ? summary.payload.data : null;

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
      const overviewCode = asFiniteNumber(overview.payload.code);
      if (overview.ok && (overviewCode === undefined || overviewCode === 0)) {
        overviewData = overview.payload.data ?? null;
      }
    } catch {}

    if (summaryData === null && overviewData === null) {
      return { kind: 'unsupported', reason: 'quota_unavailable' };
    }
    return parseDoubaoQuotaResponse(summaryData, overviewData);
  } catch {
    return { kind: 'unsupported', reason: 'quota_unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

function extractCookiesFromHeaders(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  const raw =
    typeof withGetSetCookie.getSetCookie === 'function'
      ? withGetSetCookie.getSetCookie()
      : headers.get('set-cookie') !== null
        ? [headers.get('set-cookie') ?? '']
        : [];
  const pairs: string[] = [];
  for (const item of raw) {
    const first = item.split(';')[0]?.trim();
    if (first?.includes('=')) pairs.push(first);
  }
  return pairs;
}

function mergeCookieHeader(existing: Map<string, string>, pairs: readonly string[]): string {
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    existing.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...existing.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function startDoubaoWebQrLogin(
  options: DoubaoWebQrLoginOptions = {},
  deps?: DoubaoUsageDeps,
): Promise<DoubaoWebQrLoginResult> {
  if (options.signal?.aborted) return { kind: 'cancelled' };
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QR_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_QR_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  const cookieJar = new Map<string, string>();
  const sessionPath =
    options.sessionPath ?? resolveDoubaoWebSessionPath({ ...process.env, ...(options.env ?? {}) });

  let qrPayload: Record<string, unknown>;
  try {
    const res = await fetchImpl(DOUBAO_QR_GET_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: options.signal,
    });
    mergeCookieHeader(cookieJar, extractCookiesFromHeaders(res.headers));
    const parsed: unknown = await res.json();
    if (!res.ok || !isRecord(parsed) || !isRecord(parsed.data)) {
      return {
        kind: 'failed',
        reason: 'request_failed',
        detail: `QR request failed (${res.status})`,
      };
    }
    qrPayload = parsed.data;
  } catch (error) {
    if (options.signal?.aborted) return { kind: 'cancelled' };
    return {
      kind: 'failed',
      reason: 'request_failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const token = asNonEmptyString(qrPayload.token);
  const rawQr = asNonEmptyString(qrPayload.qrcode);
  if (token === undefined || rawQr === undefined) {
    return { kind: 'failed', reason: 'request_failed', detail: 'Missing QR token or image' };
  }
  const expiresAt = toUtcInstant(qrPayload.expire_time);
  options.onScan?.(rawQr.replace(DATA_URL_PREFIX, ''));

  while (Date.now() < deadline) {
    if (options.signal?.aborted) return { kind: 'cancelled' };
    try {
      const checkUrl = `${DOUBAO_QR_CHECK_URL}?token=${encodeURIComponent(token)}`;
      const cookieHeader = [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetchImpl(checkUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(cookieHeader !== '' ? { cookie: cookieHeader } : {}),
        },
        signal: options.signal,
      });
      const merged = mergeCookieHeader(cookieJar, extractCookiesFromHeaders(res.headers));
      const parsed: unknown = await res.json();
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : {};
      const status = asNonEmptyString(data.status);
      if (status === 'new' || status === 'scanned') {
        options.onStatus?.(status);
      } else if (status === 'confirmed') {
        options.onStatus?.('confirmed');
        if (merged === '') {
          return {
            kind: 'failed',
            reason: 'request_failed',
            detail: 'QR confirmed without session cookies',
          };
        }
        writeDoubaoWebSession(
          {
            cookie: merged,
            updatedAt: new Date().toISOString(),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          },
          sessionPath,
        );
        return { kind: 'logged_in', sessionPath };
      } else if (status === 'expired') {
        return { kind: 'failed', reason: 'expired', detail: 'QR code expired' };
      } else if (status === 'refused') {
        return { kind: 'failed', reason: 'refused', detail: 'QR login refused' };
      }
    } catch (error) {
      if (options.signal?.aborted) return { kind: 'cancelled' };
      return {
        kind: 'failed',
        reason: 'request_failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    await sleep(pollIntervalMs, options.signal);
  }

  return { kind: 'failed', reason: 'timed_out', detail: 'Timed out waiting for QR confirmation' };
}
