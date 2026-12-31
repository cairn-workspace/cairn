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
const DOUBAO_WEB_AID = '497858';
const DOUBAO_WEB_HOME = 'https://www.doubao.com/';
const DOUBAO_WEB_NEXT = 'https://www.doubao.com';
const DOUBAO_WEB_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DOUBAO_SESSION_COOKIE_NAMES = ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard'] as const;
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
  readonly requestTimeoutMs?: number;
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

function cookieMapHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function hasDoubaoSessionCookie(jar: Map<string, string>): boolean {
  return DOUBAO_SESSION_COOKIE_NAMES.some((name) => (jar.get(name) ?? '') !== '');
}

function isDoubaoCookieHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'doubao.com' || host.endsWith('.doubao.com');
  } catch {
    return false;
  }
}

function buildDoubaoQrRequestUrl(base: string, token?: string): string {
  const url = new URL(base);
  url.searchParams.set('aid', DOUBAO_WEB_AID);
  url.searchParams.set('next', DOUBAO_WEB_NEXT);
  url.searchParams.set('account_sdk_source', 'web');
  url.searchParams.set('language', 'zh');
  if (token !== undefined) url.searchParams.set('token', token);
  return url.toString();
}

function doubaoCsrfToken(jar: Map<string, string>): string | undefined {
  return (
    asNonEmptyString(jar.get('passport_csrf_token')) ??
    asNonEmptyString(jar.get('passport_csrf_token_default'))
  );
}

function doubaoQrRequestHeaders(cookieHeader?: string, csrfToken?: string): Record<string, string> {
  return {
    accept: 'application/json, text/plain, */*',
    'user-agent': DOUBAO_WEB_USER_AGENT,
    origin: DOUBAO_WEB_NEXT,
    referer: DOUBAO_WEB_HOME,
    ...(cookieHeader !== undefined && cookieHeader !== '' ? { cookie: cookieHeader } : {}),
    ...(csrfToken !== undefined && csrfToken !== ''
      ? { 'x-tt-passport-csrf-token': csrfToken }
      : {}),
  };
}

async function followDoubaoRedirectCookies(
  startUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  jar: Map<string, string>,
): Promise<void> {
  let current = startUrl;
  for (let hop = 0; hop < 5 && isDoubaoCookieHost(current); hop += 1) {
    const res = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: doubaoQrRequestHeaders(cookieMapHeader(jar), doubaoCsrfToken(jar)),
      signal: signal ?? null,
    });
    mergeCookieHeader(jar, extractCookiesFromHeaders(res.headers));
    if (res.status < 300 || res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (location === null || location.trim() === '') return;
    current = new URL(location, current).toString();
  }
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

function createRequestSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parent) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parent, timeoutSignal]);
  }
  const controller = new AbortController();
  const forwardAbort = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (parent.aborted) {
    forwardAbort(parent);
  } else {
    parent.addEventListener('abort', () => forwardAbort(parent), { once: true });
    timeoutSignal.addEventListener('abort', () => forwardAbort(timeoutSignal), { once: true });
  }
  return controller.signal;
}

export async function startDoubaoWebQrLogin(
  options: DoubaoWebQrLoginOptions = {},
  deps?: DoubaoUsageDeps,
): Promise<DoubaoWebQrLoginResult> {
  if (options.signal?.aborted) return { kind: 'cancelled' };
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QR_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_QR_POLL_INTERVAL_MS;
  let deadline = Date.now() + timeoutMs;
  const cookieJar = new Map<string, string>();
  const sessionPath =
    options.sessionPath ?? resolveDoubaoWebSessionPath({ ...process.env, ...(options.env ?? {}) });

  let qrPayload: Record<string, unknown>;
  try {
    const res = await fetchImpl(buildDoubaoQrRequestUrl(DOUBAO_QR_GET_URL), {
      method: 'GET',
      headers: doubaoQrRequestHeaders(),
      signal: createRequestSignal(options.signal, requestTimeoutMs),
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
    const serverDesc = asNonEmptyString(qrPayload.description);
    const errCode = asFiniteNumber(qrPayload.error_code);
    const detail =
      serverDesc !== undefined
        ? `${serverDesc}${errCode !== undefined ? ` (error_code=${errCode})` : ''}`
        : 'Missing QR token or image';
    return { kind: 'failed', reason: 'request_failed', detail };
  }
  const expiresAt = toUtcInstant(qrPayload.expire_time);
  if (expiresAt !== undefined) {
    const expireMs = Date.parse(expiresAt);
    if (Number.isFinite(expireMs) && expireMs > Date.now()) deadline = Math.min(deadline, expireMs);
  }
  options.onScan?.(rawQr.replace(DATA_URL_PREFIX, ''));

  let consecutiveErrors = 0;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) return { kind: 'cancelled' };
    try {
      const checkUrl = buildDoubaoQrRequestUrl(DOUBAO_QR_CHECK_URL, token);
      const res = await fetchImpl(checkUrl, {
        method: 'GET',
        headers: doubaoQrRequestHeaders(cookieMapHeader(cookieJar), doubaoCsrfToken(cookieJar)),
        signal: createRequestSignal(options.signal, requestTimeoutMs),
      });
      mergeCookieHeader(cookieJar, extractCookiesFromHeaders(res.headers));
      const parsed: unknown = await res.json();
      consecutiveErrors = 0;
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : {};
      const status = asNonEmptyString(data.status);
      const checkErrCode = asFiniteNumber(data.error_code);
      const checkDesc = asNonEmptyString(data.description);
      if (
        status === 'expired' ||
        checkErrCode === 1107 ||
        (checkErrCode !== undefined &&
          checkErrCode !== 0 &&
          checkDesc !== undefined &&
          /过期|失效|expired/i.test(checkDesc))
      ) {
        return { kind: 'failed', reason: 'expired', detail: checkDesc ?? 'QR code expired' };
      }
      const checkMessage = isRecord(parsed) ? asNonEmptyString(parsed.message) : undefined;
      if (
        status === undefined &&
        ((checkErrCode !== undefined && checkErrCode !== 0) || checkMessage === 'error')
      ) {
        const detail =
          checkDesc !== undefined
            ? `${checkDesc}${checkErrCode !== undefined ? ` (error_code=${checkErrCode})` : ''}`
            : `QR status check failed${checkErrCode !== undefined ? ` (error_code=${checkErrCode})` : ''}`;
        return { kind: 'failed', reason: 'request_failed', detail };
      }
      if (status === 'new' || status === 'scanned') {
        options.onStatus?.(status);
      } else if (status === 'confirmed') {
        options.onStatus?.('confirmed');
        const redirectUrl = asNonEmptyString(data.redirect_url);
        if (
          !hasDoubaoSessionCookie(cookieJar) &&
          redirectUrl !== undefined &&
          isDoubaoCookieHost(redirectUrl)
        ) {
          try {
            await followDoubaoRedirectCookies(
              redirectUrl,
              fetchImpl,
              createRequestSignal(options.signal, requestTimeoutMs),
              cookieJar,
            );
          } catch (redirectError) {
            if (options.signal?.aborted) return { kind: 'cancelled' };
            void redirectError;
          }
        }
        if (!hasDoubaoSessionCookie(cookieJar)) {
          return {
            kind: 'failed',
            reason: 'request_failed',
            detail: 'QR confirmed without session cookies',
          };
        }
        writeDoubaoWebSession(
          {
            cookie: cookieMapHeader(cookieJar),
            updatedAt: new Date().toISOString(),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          },
          sessionPath,
        );
        return { kind: 'logged_in', sessionPath };
      } else if (status === 'refused') {
        return { kind: 'failed', reason: 'refused', detail: 'QR login refused' };
      }
    } catch (error) {
      if (options.signal?.aborted) return { kind: 'cancelled' };
      consecutiveErrors += 1;
      if (consecutiveErrors >= 10) {
        return {
          kind: 'failed',
          reason: 'request_failed',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    await sleep(pollIntervalMs, options.signal);
  }

  return { kind: 'failed', reason: 'timed_out', detail: 'Timed out waiting for QR confirmation' };
}
