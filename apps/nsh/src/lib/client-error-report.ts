import { platform, signal, Storage } from "nsh";
import { currentPlatformOs } from "./platform/index";
import { arch as nativeArch } from "os";
import { shellInfo } from "nsh/updater";
import type { FeedbackClientContext } from "../../../../packages/shared/src/tools/remote-access";
import nshConfig from "../../nsh.json";
import { submitFeedbackToServer, probeFeedbackAfterFailure } from "../api/feedback";
import { resolveReleaseChannelLabel } from "./app-update";
import { RequestError } from "./request-error";
import { STORAGE_KEYS } from "./storage-keys";

export const ERROR_REPORT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ERROR_REPORT_SPOOL_MAX = 20;
const RING_BUFFER_MAX = 40;
const MAX_RECENT_KEYS = 64;
const MAX_SUMMARY_CHARS = 360;
const MAX_DETAIL_CHARS = 800;
const MAX_CLIENT_LOGS_CHARS = 12_000;
const STORAGE_KEY = STORAGE_KEYS.ERROR_AUTO_REPORT_STATE;

export type ErrorReportSource = "update" | "local-host";

export type ErrorReportStatusView =
  | { kind: "idle" }
  | { kind: "pending"; mode: "sending" | "cached" }
  | { kind: "sent"; onServer: "sent" | "queued"; issueNumber: number | null; issueUrl: string | null }
  | { kind: "failed"; reason: "rejected" };

export interface ErrorReportSubmitInput {
  message: string;
  errorSummary: string;
  reportId: string;
  includeLogs: boolean;
  clientContext?: FeedbackClientContext;
  clientLogs?: string;
}

export interface ErrorReportSubmitResult {
  status: "sent" | "queued";
  issueUrl: string | null;
  issueNumber: number | null;
}

interface SpoolEntry {
  reportId: string;
  dedupKey: string;
  message: string;
  errorSummary: string;
  clientContext?: FeedbackClientContext;
  clientLogs: string;
  createdAt: number;
}

interface PersistedState {
  enabled: boolean;
  spool: SpoolEntry[];
  recent: Record<string, number>;
  lastFailed: SpoolEntry | null;
}

export interface ClientErrorReporterDeps {
  kv: {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
  };
  now(): number;
  platformOs: string;
  archName: string;
  osVersion: string;
  submit(input: ErrorReportSubmitInput): Promise<ErrorReportSubmitResult>;
  probe(reportId: string): Promise<ErrorReportSubmitResult | "rejected" | null>;
  createReportId(): string;
}

const SAFE_SUMMARY_FALLBACK = "desktop technical error";
const REPORT_ID_RE = /^[A-Za-z0-9_.:-]{6,80}$/;

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      out += input[i];
    }
  }
  return out;
}

function redactTechnicalText(raw: string): string {
  let text = String(raw ?? "");
  // URL credentials and query strings (magic-link codes, tokens in query params).
  text = text.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1");
  text = text.replace(/(https?:\/\/[^\s/?#"'<>]+)(?:\/[^\s?#"']*)?\?[^\s"'<>)]*/gi, "$1[query-redacted]");
  // Bearer / Authorization headers and common token shapes.
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]");
  text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[REDACTED_JWT]");
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})\b/g,
    "[REDACTED_TOKEN]",
  );
  text = text.replace(
    /["']?(password|passwd|token|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|set-cookie)["']?\s*[:=]\s*["']?[^\s"',;}]+/gi,
    "$1=[REDACTED]",
  );
  // User profile paths on Windows, macOS and Linux (never leak local account names).
  text = text.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/.\s][^\\/\s]*/gi, "$1~");
  text = text.replace(/(\/(?:Users|home)\/)[^/\s]+/g, "$1~");
  // Strip C0 control characters except newlines/tabs, then cap length.
  text = stripControlChars(text);
  return text.trim();
}

function normalizeSummaryForDedup(raw: string): string {
  return redactTechnicalText(raw)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
    .replace(/0x[0-9a-f]{4,}/g, "<hex>")
    .replace(/\bpid[=: ]*\d+\b/g, "pid=<n>")
    .replace(/\b\d{5,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function toNodePlatform(osName: string): FeedbackClientContext["platform"] | null {
  const os = osName.toLowerCase();
  if (os === "windows" || os === "win32") return "win32";
  if (os === "macos" || os === "darwin") return "darwin";
  if (os === "linux") return "linux";
  return null;
}

function toNodeArch(raw: string): string {
  const a = raw.trim().toLowerCase();
  if (a === "x86_64" || a === "amd64" || a === "x64") return "x64";
  if (a === "aarch64" || a === "arm64") return "arm64";
  return a.slice(0, 32) || "unknown";
}

function is422(err: unknown): boolean {
  if (err instanceof RequestError) return err.status === 422;
  return (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status?: unknown }).status === 422
  );
}

function isValidSpoolEntry(value: unknown): value is SpoolEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Partial<SpoolEntry>;
  return (
    typeof e.reportId === "string" &&
    REPORT_ID_RE.test(e.reportId) &&
    typeof e.dedupKey === "string" &&
    e.dedupKey.length > 0 &&
    typeof e.message === "string" &&
    e.message.trim().length > 0 &&
    typeof e.errorSummary === "string" &&
    typeof e.clientLogs === "string" &&
    typeof e.createdAt === "number"
  );
}

function readPersistedState(raw: string | null): PersistedState {
  const fallback: PersistedState = { enabled: true, spool: [], recent: {}, lastFailed: null };
  if (raw === null || raw === "") return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedState> | null;
    if (!parsed || typeof parsed !== "object") return fallback;
    const recent: Record<string, number> = {};
    if (parsed.recent && typeof parsed.recent === "object") {
      for (const [k, ts] of Object.entries(parsed.recent)) {
        if (typeof ts === "number" && Number.isFinite(ts)) recent[k] = ts;
      }
    }
    const rawSpool = Array.isArray(parsed.spool) ? parsed.spool : [];
    const seenIds = new Set<string>();
    const spool: SpoolEntry[] = [];
    for (const item of rawSpool) {
      if (!isValidSpoolEntry(item) || seenIds.has(item.reportId)) continue;
      seenIds.add(item.reportId);
      spool.push(item);
      if (spool.length >= ERROR_REPORT_SPOOL_MAX) break;
    }
    const lastFailed = isValidSpoolEntry(parsed.lastFailed) ? parsed.lastFailed : null;
    return {
      enabled: parsed.enabled !== false,
      spool,
      recent,
      lastFailed,
    };
  } catch {
    return fallback;
  }
}

function defaultCreateReportId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `err_${uuid.replace(/-/g, "")}`.slice(0, 40);
  } catch {
    // Fall through to non-crypto fallback (still satisfies reportId charset/length).
  }
  return `err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function createClientErrorReporter(deps: ClientErrorReporterDeps) {
  const ring: string[] = [];
  let queue: Promise<void> = Promise.resolve();
  let latestTrackedId: string | null = null;

  const pushRing = (line: string) => {
    const stamp = new Date(deps.now()).toISOString();
    ring.push(`[${stamp}] ${redactTechnicalText(line)}`);
    if (ring.length > RING_BUFFER_MAX) ring.splice(0, ring.length - RING_BUFFER_MAX);
  };

  const runExclusive = (job: () => Promise<void>): Promise<void> => {
    const next = queue.then(job, job);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const persist = async (state: PersistedState): Promise<void> => {
    await deps.kv.setItem(STORAGE_KEY, JSON.stringify(state));
  };

  const readState = async (): Promise<PersistedState> =>
    readPersistedState(await deps.kv.getItem(STORAGE_KEY).catch(() => null));

  const buildClientContext = (appVersion: string, channel: string): FeedbackClientContext | undefined => {
    const nodePlatform = toNodePlatform(deps.platformOs);
    if (nodePlatform === null) return undefined;
    return {
      platform: nodePlatform,
      arch: toNodeArch(deps.archName),
      ...(deps.osVersion ? { osVersion: deps.osVersion.slice(0, 64) } : {}),
      ...(appVersion ? { appVersion: appVersion.slice(0, 64) } : {}),
      ...(channel ? { channel: channel.slice(0, 32) } : {}),
    };
  };

  const buildClientLogs = (detail: string): string => {
    const detailLine = detail ? redactTechnicalText(detail).slice(0, MAX_DETAIL_CHARS) : "";
    const body = [...ring, ...(detailLine ? [`Failure detail: ${detailLine}`] : [])].join("\n");
    return body.slice(-MAX_CLIENT_LOGS_CHARS);
  };

  const isTracked = (reportId: string): boolean =>
    latestTrackedId === null || latestTrackedId === reportId;

  const deliverEntryInLock = async (
    entry: SpoolEntry,
    isManualRetry: boolean,
  ): Promise<void> => {
    const fresh = await readState();
    if (!isManualRetry && !fresh.enabled) return;
    if (isTracked(entry.reportId)) {
      errorReportStatus.set({ kind: "pending", mode: "sending" });
    }
    pushRing(`submit attempt reportId=${entry.reportId} sourceKey=${entry.dedupKey}`);
    try {
      const res = await deps.submit({
        message: entry.message,
        errorSummary: entry.errorSummary,
        reportId: entry.reportId,
        includeLogs: true,
        ...(entry.clientContext ? { clientContext: entry.clientContext } : {}),
        ...(entry.clientLogs ? { clientLogs: entry.clientLogs } : {}),
      });
      const after = await readState();
      after.spool = after.spool.filter((s) => s.reportId !== entry.reportId);
      if (after.lastFailed?.reportId === entry.reportId) after.lastFailed = null;
      await persist(after);
      pushRing(`delivered outcome=${res.status} reportId=${entry.reportId}`);
      if (isTracked(entry.reportId)) {
        errorReportStatus.set({
          kind: "sent",
          onServer: res.status,
          issueNumber: res.issueNumber,
          issueUrl: res.issueUrl,
        });
      }
      return;
    } catch (err) {
      const rejected422 = is422(err);
      let probed: ErrorReportSubmitResult | "rejected" | null = null;
      if (!rejected422) {
        probed = await deps.probe(entry.reportId).catch(() => null);
      }

      if (probed && probed !== "rejected") {
        const after = await readState();
        after.spool = after.spool.filter((s) => s.reportId !== entry.reportId);
        if (after.lastFailed?.reportId === entry.reportId) after.lastFailed = null;
        await persist(after);
        pushRing(`probe settled outcome=${probed.status} reportId=${entry.reportId}`);
        if (isTracked(entry.reportId)) {
          errorReportStatus.set({
            kind: "sent",
            onServer: probed.status,
            issueNumber: probed.issueNumber,
            issueUrl: probed.issueUrl,
          });
        }
        return;
      }

      const after = await readState();
      if (rejected422 || probed === "rejected") {
        // Terminal server/validation rejection: never keep in auto spool; only explicit user retry.
        after.spool = after.spool.filter((s) => s.reportId !== entry.reportId);
        after.lastFailed = entry;
        await persist(after);
        pushRing(`rejected terminally reportId=${entry.reportId}; removed from auto spool`);
        if (isTracked(entry.reportId)) {
          errorReportStatus.set({ kind: "failed", reason: "rejected" });
        }
        return;
      }

      // Transient failure (offline, unpaired, 5xx after probe): entry is already in spool from before
      // submit was attempted, so leave spool untouched. Never resurrect an entry removed meanwhile by
      // a sibling window (delivered, rejected, evicted, or cleared by turning consent off).
      pushRing(`transient failure; awaiting reconnect reportId=${entry.reportId}`);
      if (isTracked(entry.reportId)) {
        errorReportStatus.set({ kind: "pending", mode: "cached" });
      }
    }
  };

  const loadIntoSignals = async (): Promise<void> => {
    const state = await readState();
    errorAutoReportEnabled.set(state.enabled);
  };

  const reportFailure = (
    input: { source: ErrorReportSource; errorSummary: string; technicalDetail?: string },
    versions: { appVersion: string; channel: string },
  ): Promise<void> =>
    runExclusive(async () => {
      const now = deps.now();
      const safeSummary =
        redactTechnicalText(input.errorSummary).replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_CHARS) ||
        SAFE_SUMMARY_FALLBACK;
      const state = await readState();
      pushRing(`failure source=${input.source} summary=${safeSummary}`);
      errorAutoReportEnabled.set(state.enabled);
      if (!state.enabled) return;

      // Prune expired cooldown entries and bound map size.
      const cutoff = now - ERROR_REPORT_DEDUP_WINDOW_MS;
      for (const [k, ts] of Object.entries(state.recent)) {
        if (ts <= cutoff) delete state.recent[k];
      }
      const recentKeys = Object.keys(state.recent);
      if (recentKeys.length >= MAX_RECENT_KEYS) {
        recentKeys
          .sort((a, b) => state.recent[a] - state.recent[b])
          .slice(0, recentKeys.length - MAX_RECENT_KEYS + 1)
          .forEach((k) => {
            delete state.recent[k];
          });
      }

      const norm = normalizeSummaryForDedup(input.errorSummary) || safeSummary.toLowerCase();
      const dedupKey = `d_${fnv1aHex(`${input.source}|${versions.appVersion}|${norm}`)}`;
      const alreadyQueued = state.spool.some((s) => s.dedupKey === dedupKey);
      if (state.recent[dedupKey] !== undefined || alreadyQueued) {
        pushRing(`deduplicated within cooldown key=${dedupKey}`);
        return;
      }

      let rid = deps.createReportId();
      if (!REPORT_ID_RE.test(rid)) rid = defaultCreateReportId();
      const clientContext = buildClientContext(versions.appVersion, versions.channel);
      const entry: SpoolEntry = {
        reportId: rid,
        dedupKey,
        message: `[${input.source}] ${safeSummary}`.slice(0, 400),
        errorSummary: safeSummary.slice(0, 380),
        ...(clientContext ? { clientContext } : {}),
        clientLogs: buildClientLogs(input.technicalDetail ?? input.errorSummary),
        createdAt: now,
      };

      // Bounded spool: if full, evict oldest unsent entry and append the newest.
      const kept = state.spool.filter((s) => s.dedupKey !== dedupKey);
      while (kept.length >= ERROR_REPORT_SPOOL_MAX) kept.shift();
      kept.push(entry);
      state.spool = kept;
      state.recent[dedupKey] = now;
      latestTrackedId = entry.reportId;
      await persist(state);
      await deliverEntryInLock(entry, false);
    });

  return {
    reportFailure,
    loadIntoSignals,
    flushPending(): Promise<void> {
      return runExclusive(async () => {
        const initial = await readState();
        errorAutoReportEnabled.set(initial.enabled);
        if (!initial.enabled || initial.spool.length === 0) return;
        for (const candidate of initial.spool.slice(0, ERROR_REPORT_SPOOL_MAX)) {
          const cur = await readState();
          if (!cur.enabled) break;
          const entry = cur.spool.find((s) => s.reportId === candidate.reportId);
          if (!entry) continue;
          await deliverEntryInLock(entry, false);
        }
      });
    },
    setEnabled(on: boolean): Promise<void> {
      return runExclusive(async () => {
        const state = await readState();
        state.enabled = on;
        if (!on) {
          // Privacy: turning auto-report off discards unsent spooled items and lastFailed payload.
          state.spool = [];
          state.lastFailed = null;
          errorReportStatus.set({ kind: "idle" });
        }
        await persist(state);
        errorAutoReportEnabled.set(on);
      });
    },
    retryLastFailed(): Promise<void> {
      return runExclusive(async () => {
        const state = await readState();
        if (!state.lastFailed) return;
        const st = errorReportStatus();
        if (st.kind === "pending" && st.mode === "sending") return;
        latestTrackedId = state.lastFailed.reportId;
        await deliverEntryInLock(state.lastFailed, true);
      });
    },
  };
}

export const errorAutoReportEnabled = signal(true);
export const errorReportStatus = signal<ErrorReportStatusView>({ kind: "idle" });

function resolveAppVersion(): string {
  try {
    return shellInfo().version || nshConfig.version || "0.1.0";
  } catch {
    return nshConfig.version || "0.1.0";
  }
}

function resolveChannel(): string {
  const raw = (nshConfig as { updater?: { url?: unknown } }).updater;
  return resolveReleaseChannelLabel(typeof raw?.url === "string" ? raw.url : null);
}

const defaultReporter = createClientErrorReporter({
  kv: {
    getItem: (key) => Storage.getItem(key),
    setItem: (key, value) => Storage.setItem(key, value),
  },
  now: () => Date.now(),
  platformOs: currentPlatformOs(),
  archName: nativeArch(),
  osVersion: platform.version,
  submit: (input) => submitFeedbackToServer(input),
  probe: (reportId) => probeFeedbackAfterFailure(reportId),
  createReportId: defaultCreateReportId,
});

export function notifyClientTechnicalFailure(input: {
  source: ErrorReportSource;
  errorSummary: string;
  technicalDetail?: string;
}): Promise<void> {
  return defaultReporter
    .reportFailure(input, { appVersion: resolveAppVersion(), channel: resolveChannel() })
    .catch(() => {});
}

export function flushClientErrorReportSpool(): Promise<void> {
  return defaultReporter.flushPending().catch(() => {});
}

export function setClientErrorAutoReportEnabled(on: boolean): void {
  errorAutoReportEnabled.set(on);
  void defaultReporter.setEnabled(on).catch(() => {});
}

export function retryClientErrorReportNow(): void {
  void defaultReporter.retryLastFailed().catch(() => {});
}

let activeSubscriptions = 0;
let stopStorageListener: (() => void) | null = null;

export function startClientErrorAutoReport(): () => void {
  activeSubscriptions += 1;
  if (activeSubscriptions === 1) {
    stopStorageListener = Storage.on("change", (change) => {
      if (change.key !== null && change.key !== STORAGE_KEY) return;
      void Storage.getItem(STORAGE_KEY)
        .then((raw) => {
          const state = readPersistedState(raw);
          errorAutoReportEnabled.set(state.enabled);
        })
        .catch(() => {});
    });
    void defaultReporter.loadIntoSignals().catch(() => {});
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    activeSubscriptions = Math.max(0, activeSubscriptions - 1);
    if (activeSubscriptions === 0 && stopStorageListener) {
      stopStorageListener();
      stopStorageListener = null;
    }
  };
}
