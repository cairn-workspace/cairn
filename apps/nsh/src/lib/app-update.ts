export type AppUpdatePhase = "idle" | "checking" | "downloading" | "ready" | "installing" | "failed";

export interface AppUpdateFound {
  version: string;
  notes?: string | null;
  notesZh?: string | null;
  canInstall: boolean;
}

export interface AppUpdateProgress {
  received: number;
  total?: number | null;
}

export interface AppUpdateStageResult {
  generation: string;
}

export interface AppUpdateLaunchInput {
  generation: string;
  version: string;
}

export interface AppUpdateOutcomeSnapshot {
  outcome: "checking" | "downloaded" | "activated" | "rolled-back" | "failed" | "ok";
  generation: string;
  phase: string;
  reason: string | null;
  osErrorCode: number | null;
  archivePath: string;
  recordedAtUnixMs: number;
}

export interface AppUpdateApi {
  check(): Promise<AppUpdateFound | null>;
  /**
   * Optional abortable manifest peek that does not acquire `nsh-core`'s
   * updater lock or disturb a verified downloaded archive.
   */
  peekLatestVersion?(signal: AbortSignal): Promise<string | null>;
  download(onProgress: (progress: AppUpdateProgress) => void, signal: AbortSignal): Promise<void>;
  /**
   * Unpacks the verified download into an immutable generation and switches
   * `state/current.json` atomically. Never renames over running executables.
   */
  prepareGeneration(version: string): Promise<AppUpdateStageResult>;
  /**
   * Starts the outer launcher / handoff bootstrap (or non-Windows installed binary)
   * for the staged generation. Returns once the launcher is spawned; caller calls
   * `quitApp()` to end the current process cleanly.
   */
  launchStaged(input: AppUpdateLaunchInput): Promise<void>;
  quitApp(): void;
  scheduleQuitHandoff?(): Promise<void>;
  markBootHealthy?(): Promise<boolean>;
  readLastUpdateResult?(): Promise<AppUpdateOutcomeSnapshot | null>;
  shouldBackOff?(version: string, cooldownMs: number): Promise<boolean>;
}

export interface AppUpdateState {
  phase: AppUpdatePhase;
  version: string | null;
  notes: string | null;
  notesZh?: string | null;
  progress: number | null;
  error: string | null;
}

export const IDLE_APP_UPDATE: AppUpdateState = {
  phase: "idle",
  version: null,
  notes: null,
  notesZh: null,
  progress: null,
  error: null,
};

export interface AppUpdateSettingsSummary {
  detail: string | null;
  actionLabel: string;
  tone: "muted" | "accent" | "error";
  busy: boolean;
  primary: boolean;
  canRelaunch: boolean;
  showProgress: boolean;
}

export {
  type ChannelReleaseEntry,
  type ChannelReleasesMap,
  fetchAllChannelReleases,
  nonEmptyNotes,
  RELEASE_CANARY_URL,
  RELEASE_CHANNEL_LABELS,
  RELEASE_CHANNELS,
  RELEASE_STABLE_URL,
  RELEASES_API_URL,
  type ReleaseChannelId,
  releasePageUrlForChannel,
  resolveLocalizedReleaseNotes,
} from "./changelog-releases";
import { nonEmptyNotes, RELEASE_CANARY_URL, RELEASE_STABLE_URL } from "./changelog-releases";
import { compareSemverVersions } from "./onboarding-update-policy";
import { t } from "../i18n";

export const DEFAULT_RELAUNCH_RECHECK_TIMEOUT_MS = 3_000;
export const DEFAULT_RELAUNCH_WATCHDOG_MS = 15_000;
export const DEFAULT_UPDATE_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
export const CANARY_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function resolveReleaseChannelLabel(updaterUrl?: string | null): "Canary" | "Stable" {
  return updaterUrl && updaterUrl.includes("/nsh-canary/") ? "Canary" : "Stable";
}

export function resolveAppUpdateCheckIntervalMs(updaterUrl?: string | null): number {
  return resolveReleaseChannelLabel(updaterUrl) === "Canary"
    ? CANARY_UPDATE_CHECK_INTERVAL_MS
    : DEFAULT_UPDATE_CHECK_INTERVAL_MS;
}

export function compareUpdateVersions(a: string, b: string): number {
  const cmp = compareSemverVersions(a, b);
  if (cmp !== null) return cmp;
  return a === b ? 0 : 1;
}

export function resolveReleasePageUrl(updaterUrl?: string | null): string {
  return resolveReleaseChannelLabel(updaterUrl) === "Canary" ? RELEASE_CANARY_URL : RELEASE_STABLE_URL;
}

export type ReleaseNoteKind = "highlights" | "new" | "improved" | "fixed" | "other";

export interface ReleaseNoteItem {
  topic?: string;
  separator?: ":" | "\uff1a";
  text: string;
  pr?: string;
}

export interface ReleaseNoteSection {
  kind: ReleaseNoteKind;
  label: string;
  items: ReleaseNoteItem[];
}

export interface ReleaseNoteMeta {
  headline?: string;
  date?: string;
}

const SECTION_META: { re: RegExp; kind: ReleaseNoteKind; zh: string; en: string }[] = [
  { re: /^###\s+(?:highlights\b|\u4eae\u70b9)/i, kind: "highlights", zh: "\u4eae\u70b9", en: "Highlights" },
  { re: /^###\s+(?:new\b|added\b|\u65b0\u589e)/i, kind: "new", zh: "\u65b0\u589e", en: "New" },
  { re: /^###\s+(?:improvements?\b|improved\b|changed\b|\u4f18\u5316|\u6539\u8fdb)/i, kind: "improved", zh: "\u4f18\u5316", en: "Improvements" },
  { re: /^###\s+(?:fix(?:es|ed)?\b|\u4fee\u590d)/i, kind: "fixed", zh: "\u4fee\u590d", en: "Fixes" },
];

const EMPTY_SUMMARY_RE = /\b0\s+user-facing\s+update\(s\)/i;

function splitPrTag(raw: string): ReleaseNoteItem {
  const cleaned = raw.replace(/^\s*[-*•]\s+/, "").trim();
  const prMatch = cleaned.match(/\s*\((#\d+)\)\s*$/);
  const pr = prMatch?.[1];
  const body = prMatch ? cleaned.slice(0, prMatch.index).trim() : cleaned;
  const boldTopic = body.match(/^\*\*([^*]+?)([:\uff1a])\*\*\s+([\s\S]+)$/);
  if (boldTopic) {
    return {
      topic: boldTopic[1]!.trim(),
      separator: boldTopic[2] as ":" | "\uff1a",
      text: boldTopic[3]!.trim(),
      ...(pr ? { pr } : {}),
    };
  }
  const plainTopic = body.match(/^([A-Za-z][A-Za-z0-9 .+\-/]{1,24}|[\u4e00-\u9fa5A-Za-z0-9]{2,12})([:\uff1a])\s+([\s\S]+)$/);
  if (plainTopic && !/^https?$/i.test(plainTopic[1]!)) {
    return {
      topic: plainTopic[1]!.trim(),
      separator: plainTopic[2] as ":" | "\uff1a",
      text: plainTopic[3]!.trim(),
      ...(pr ? { pr } : {}),
    };
  }
  return { text: body, ...(pr ? { pr } : {}) };
}

export function formatReleaseNoteItemMarkdown(item: ReleaseNoteItem): string {
  const head = item.topic ? `**${item.topic}${item.separator ?? ":"}** ` : "";
  const tail = item.pr ? ` ${item.pr}` : "";
  return `${head}${item.text}${tail}`;
}

export function parseReleaseMeta(notes: string | null | undefined): ReleaseNoteMeta {
  if (!notes) return {};
  const lines = notes.split(/\r?\n/);
  let headline: string | undefined;
  let date: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!headline && /^#\s+/.test(line)) {
      const candidate = line.replace(/^#\s+/, "").trim();
      if (!/^cairn\s+(canary|stable)\b/i.test(candidate)) headline = candidate;
    }
    if (!date) {
      const match = line.match(/\b(\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4})\b/);
      if (match) date = match[1];
    }
  }
  return { ...(headline ? { headline } : {}), ...(date ? { date } : {}) };
}

function stripNoiseBlocks(markdown: string): string {
  return markdown
    .replace(/<details[\s\S]*?<\/details>/gi, "")
    .replace(/^\s*#+\s*(?:install|first launch|\u5b89\u88c5|\u9996\u6b21\u542f\u52a8)[\s\S]*$/gim, "")
    .replace(/^\s*Full history:.*$/gim, "")
    .trim();
}

function pickLanguageBlock(markdown: string, isZh: boolean): string {
  const blocks = new Map<string, string[]>();
  let lang: "zh" | "en" | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s*\u4e2d\u6587\u8bf4\u660e\s*$/.test(line.trim())) {
      lang = "zh";
      blocks.set("zh", []);
      continue;
    }
    if (/^##\s*English\s*$/i.test(line.trim())) {
      lang = "en";
      blocks.set("en", []);
      continue;
    }
    if (/^##\s+/.test(line.trim())) {
      lang = null;
      continue;
    }
    if (lang) blocks.get(lang)?.push(line);
  }
  const zh = blocks.get("zh")?.join("\n").trim();
  const en = blocks.get("en")?.join("\n").trim();
  if (isZh && zh) return zh;
  if (!isZh && en) return en;
  if (zh) return zh;
  if (en) return en;
  return markdown;
}

export function parseStructuredReleaseNotes(
  notes: string | null | undefined,
  locale?: string | null,
): ReleaseNoteSection[] {
  if (!notes) return [];
  const cleaned = stripNoiseBlocks(notes);
  if (!cleaned || EMPTY_SUMMARY_RE.test(cleaned)) return [];
  const isZh = !locale || locale.toLowerCase().startsWith("zh");
  const scoped = pickLanguageBlock(cleaned, isZh);
  const lines = scoped.split(/\r?\n/);
  const sections: ReleaseNoteSection[] = [];
  let current: ReleaseNoteSection | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("# ") || line.startsWith("> ") || line.startsWith("## ")) continue;
    const heading = SECTION_META.find((meta) => meta.re.test(line));
    if (heading) {
      current = { kind: heading.kind, label: isZh ? heading.zh : heading.en, items: [] };
      sections.push(current);
      continue;
    }
    if (/^###\s+/.test(line)) {
      current = { kind: "other", label: line.replace(/^###\s+/, "").trim(), items: [] };
      sections.push(current);
      continue;
    }
    if (/^[-*•]\s+/.test(line) || !line.startsWith("<")) {
      const item = splitPrTag(line);
      if (!item.text) continue;
      if (/^(?:\u4f8b\u884c\u7ef4\u62a4\u6784\u5efa|maintenance rebuild)/i.test(item.text)) continue;
      if (!current) {
        current = { kind: "other", label: isZh ? "\u66f4\u65b0\u5185\u5bb9" : "Changes", items: [] };
        sections.push(current);
      }
      current.items.push(item);
    }
  }

  return sections.filter((section) => section.items.length > 0);
}

export function parseReleaseNotesLines(notes: string | null | undefined): string[] {
  if (!notes) return [];
  return notes
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•]\s+/, "").trim())
    .filter((line) => line.length > 0);
}

export function formatUpdatePercent(progress: number | null): string | null {
  if (progress === null || !Number.isFinite(progress)) return null;
  return `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
}

export function appUpdateTooltip(state: AppUpdateState): string {
  const version = state.version;
  const pct = formatUpdatePercent(state.progress);
  switch (state.phase) {
    case "downloading":
      if (version && pct) return t("appUpdate.downloadingVersionPct", { version, pct });
      if (version) return t("appUpdate.downloadingVersion", { version });
      return pct ? t("appUpdate.downloadingPct", { pct }) : t("appUpdate.downloading");
    case "ready":
      return version ? t("appUpdate.restartVersion", { version }) : t("appUpdate.restart");
    case "installing":
      return version ? t("appUpdate.restartingVersion", { version }) : t("appUpdate.restarting");
    case "failed":
      return state.error ? t("appUpdate.failedRetryWithError", { error: state.error }) : t("appUpdate.failedRetry");
    case "checking":
      return t("appUpdate.checking");
    case "idle":
      return t("appUpdate.check");
  }
}

export function appUpdateSettingsSummary(state: AppUpdateState): AppUpdateSettingsSummary {
  const version = state.version;
  const pct = formatUpdatePercent(state.progress);
  switch (state.phase) {
    case "checking":
      return {
        detail: t("appUpdate.checkingNew"),
        actionLabel: t("appUpdate.checkingBtn"),
        tone: "muted",
        busy: true,
        primary: false,
        canRelaunch: false,
        showProgress: false,
      };
    case "downloading":
      return {
        detail: version
          ? pct
            ? t("appUpdate.downloadingNewVersionPct", { version, pct })
            : t("appUpdate.downloadingNewVersion", { version })
          : pct
            ? t("appUpdate.downloadingNewPct", { pct })
            : t("appUpdate.downloadingNew"),
        actionLabel: pct ? t("appUpdate.downloadingBtnPct", { pct }) : t("appUpdate.downloadingBtn"),
        tone: "accent",
        busy: true,
        primary: false,
        canRelaunch: false,
        showProgress: true,
      };
    case "ready":
      return {
        detail: version ? t("appUpdate.readyVersion", { version }) : t("appUpdate.ready"),
        actionLabel: t("appUpdate.restart"),
        tone: "accent",
        busy: false,
        primary: true,
        canRelaunch: true,
        showProgress: false,
      };
    case "installing":
      return {
        detail: version ? t("appUpdate.restartingVersion", { version }) : t("appUpdate.restarting"),
        actionLabel: t("appUpdate.restartingBtn"),
        tone: "accent",
        busy: true,
        primary: true,
        canRelaunch: false,
        showProgress: false,
      };
    case "failed":
      return {
        detail: state.error ? t("appUpdate.failedWithError", { error: state.error }) : t("appUpdate.failed"),
        actionLabel: t("appUpdate.retry"),
        tone: "error",
        busy: false,
        primary: false,
        canRelaunch: false,
        showProgress: false,
      };
    case "idle":
      return {
        detail: null,
        actionLabel: t("appUpdate.checkEllipsis"),
        tone: "muted",
        busy: false,
        primary: false,
        canRelaunch: false,
        showProgress: false,
      };
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

const UPDATE_OUTCOME_VALUES = new Set<AppUpdateOutcomeSnapshot["outcome"]>([
  "checking",
  "downloaded",
  "activated",
  "rolled-back",
  "failed",
  "ok",
]);

export function parseAppUpdateOutcome(raw: string): AppUpdateOutcomeSnapshot | null {
  if (!raw || !raw.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.outcome !== "string" || !UPDATE_OUTCOME_VALUES.has(record.outcome as AppUpdateOutcomeSnapshot["outcome"])) {
    return null;
  }
  if (typeof record.generation !== "string" || record.generation.length === 0) return null;
  if (typeof record.phase !== "string" || record.phase.length === 0) return null;
  if (typeof record.archivePath !== "string" || record.archivePath.length === 0) return null;
  if (typeof record.recordedAtUnixMs !== "number" || !Number.isFinite(record.recordedAtUnixMs)) return null;
  if (record.reason !== null && typeof record.reason !== "string") return null;
  if (record.osErrorCode !== null && (typeof record.osErrorCode !== "number" || !Number.isFinite(record.osErrorCode))) {
    return null;
  }
  return {
    outcome: record.outcome as AppUpdateOutcomeSnapshot["outcome"],
    generation: record.generation,
    phase: record.phase,
    reason: (record.reason as string | null) ?? null,
    osErrorCode: (record.osErrorCode as number | null) ?? null,
    archivePath: record.archivePath,
    recordedAtUnixMs: record.recordedAtUnixMs,
  };
}

export function shouldShowAppUpdateOutcomeProblem(phase: AppUpdatePhase): boolean {
  return phase === "idle";
}

export function appUpdateOutcomeStatusText(outcome: AppUpdateOutcomeSnapshot | null): string | null {
  if (!outcome) return null;
  if (outcome.outcome !== "rolled-back" && outcome.outcome !== "failed") return null;
  const baseReason = (outcome.reason && outcome.reason.trim()) || outcome.phase;
  const reason = outcome.osErrorCode !== null ? `${baseReason} (code ${outcome.osErrorCode})` : baseReason;
  return outcome.outcome === "rolled-back"
    ? t("appUpdate.rolledBackStatus", { reason })
    : t("appUpdate.lastFailedStatus", { reason });
}

export function createAppUpdateController(
  api: AppUpdateApi,
  publish: (state: AppUpdateState) => void,
  options?: {
    relaunchRecheckTimeoutMs?: number;
    relaunchWatchdogMs?: number;
    autoRetryCooldownMs?: number;
    nowMs?: () => number;
  },
) {
  const relaunchRecheckTimeoutMs = options?.relaunchRecheckTimeoutMs ?? DEFAULT_RELAUNCH_RECHECK_TIMEOUT_MS;
  const relaunchWatchdogMs = options?.relaunchWatchdogMs ?? 0;
  const autoRetryCooldownMs = options?.autoRetryCooldownMs ?? DEFAULT_UPDATE_RETRY_COOLDOWN_MS;
  const nowMs = options?.nowMs ?? Date.now;
  let state = IDLE_APP_UPDATE;
  let busy = false;
  let download: AbortController | null = null;
  let relaunchWatchdog: ReturnType<typeof setTimeout> | null = null;
  let staged: AppUpdateLaunchInput | null = null;
  let lastFailure: { version: string; atMs: number } | null = null;

  const clearRelaunchWatchdog = () => {
    if (relaunchWatchdog !== null) {
      clearTimeout(relaunchWatchdog);
      relaunchWatchdog = null;
    }
  };

  const set = (patch: Partial<AppUpdateState>) => {
    clearRelaunchWatchdog();
    state = { ...state, ...patch };
    publish(state);
  };

  const clear = () => {
    staged = null;
    set({ phase: "idle", version: null, notes: null, notesZh: null, progress: null, error: null });
  };

  async function downloadAndStage(
    found: AppUpdateFound,
    opts?: { scheduleQuit?: boolean },
  ): Promise<boolean> {
    const scheduleQuit = opts?.scheduleQuit ?? true;
    set({
      phase: "downloading",
      version: found.version,
      notes: found.notes ?? null,
      notesZh: found.notesZh ?? null,
      progress: null,
      error: null,
    });
    const controller = new AbortController();
    download = controller;
    try {
      await api.download(
        ({ received, total }) =>
          set({ progress: total && total > 0 ? Math.max(0, Math.min(1, received / total)) : null }),
        controller.signal,
      );
    } catch (err) {
      if (isAbort(err)) {
        clear();
        return false;
      }
      throw err;
    } finally {
      download = null;
    }
    const prepared = await api.prepareGeneration(found.version);
    if (!prepared || !prepared.generation) {
      throw new Error(`prepare-generation returned an empty generation for ${found.version}`);
    }
    staged = { generation: prepared.generation, version: found.version };
    set({ phase: "ready", progress: 1, error: null });
    if (scheduleQuit && api.scheduleQuitHandoff) {
      void api.scheduleQuitHandoff().catch(() => {});
    }
    return true;
  }

  async function peekLatestWithinBudget(): Promise<string | null> {
    if (!api.peekLatestVersion) return null;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        if (!Number.isFinite(relaunchRecheckTimeoutMs) || relaunchRecheckTimeoutMs <= 0) return;
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, relaunchRecheckTimeoutMs);
      });
      const result = await Promise.race([
        api.peekLatestVersion(controller.signal).catch(() => null),
        timeoutPromise,
      ]);
      return typeof result === "string" && result.trim().length > 0 ? result.trim() : null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function shouldSkipAutoRetry(version: string): Promise<boolean> {
    if (autoRetryCooldownMs > 0 && lastFailure) {
      if (lastFailure.version === version && nowMs() - lastFailure.atMs < autoRetryCooldownMs) {
        return true;
      }
    }
    if (api.shouldBackOff) {
      try {
        if (await api.shouldBackOff(version, autoRetryCooldownMs)) return true;
      } catch {
      }
    }
    return false;
  }

  async function check(options?: { manual?: boolean }): Promise<void> {
    if (busy) return;
    busy = true;
    const manual = options?.manual === true;
    if (manual) lastFailure = null;
    const waiting = state.phase === "ready" ? state.version : null;
    if (!waiting) set({ phase: "checking", error: null, progress: null });
    try {
      const found = await api.check();
      if (!found || !found.canInstall) {
        clear();
        return;
      }
      if (waiting !== null && compareUpdateVersions(found.version, waiting) <= 0) return;
      if (!manual && (await shouldSkipAutoRetry(found.version))) {
        if (!waiting) clear();
        return;
      }
      await downloadAndStage(found);
      lastFailure = null;
    } catch (err) {
      lastFailure = { version: state.version ?? "", atMs: nowMs() };
      if (!waiting || state.phase !== "ready") set({ phase: "failed", error: errorText(err) });
    } finally {
      busy = false;
    }
  }

  async function relaunch(): Promise<void> {
    if (busy || state.phase !== "ready") return;
    busy = true;
    const readyVersion = state.version;
    set({ phase: "installing", error: null });
    try {
      if (readyVersion) {
        let shouldCheck = !api.peekLatestVersion;
        if (api.peekLatestVersion) {
          const peeked = await peekLatestWithinBudget();
          shouldCheck = peeked !== null && compareUpdateVersions(peeked, readyVersion) > 0;
        }
        if (shouldCheck) {
          let found: AppUpdateFound | null = null;
          let checkFailed = false;
          try {
            found = await api.check();
          } catch (err) {
            if (isSignatureVerificationError(err)) throw err;
            checkFailed = true;
          }
          if (!checkFailed) {
            if (!found || !found.canInstall) {
              clear();
              busy = false;
              return;
            }
            if (compareUpdateVersions(found.version, readyVersion) > 0) {
              const stagedOk = await downloadAndStage(found, { scheduleQuit: false });
              if (!stagedOk) {
                busy = false;
                return;
              }
              set({ phase: "installing", progress: 1, error: null });
            }
          }
        }
      }
      const launchTarget: AppUpdateLaunchInput =
        staged && staged.generation
          ? staged
          : { generation: readyVersion ?? state.version ?? "", version: readyVersion ?? state.version ?? "" };
      await api.launchStaged(launchTarget);
      api.quitApp();
      if (Number.isFinite(relaunchWatchdogMs) && relaunchWatchdogMs > 0) {
        clearRelaunchWatchdog();
        relaunchWatchdog = setTimeout(() => {
          relaunchWatchdog = null;
          if (state.phase !== "installing") return;
          busy = false;
          set({
            phase: "failed",
            error: t("appUpdate.relaunchDidNotRestart"),
          });
        }, relaunchWatchdogMs);
      }
    } catch (err) {
      staged = null;
      lastFailure = { version: state.version ?? "", atMs: nowMs() };
      busy = false;
      set({ phase: "failed", error: errorText(err) });
    }
  }

  function cancel(): void {
    clearRelaunchWatchdog();
    download?.abort();
  }

  return { state: () => state, check, relaunch, cancel };
}

export interface UpdaterSourceSpec {
  readonly id: string;
  readonly channel?: string;
  readonly label: string;
  readonly url: string;
}

export interface UpdaterConfigLike {
  readonly url?: string | null;
  readonly channels?: Readonly<Record<string, string>> | null;
}

export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 8_000;
export const DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS = 20_000;
export const UPDATE_CHECK_FAST_RETRY_DELAYS_MS = [15_000, 30_000, 60_000] as const;

const TRANSIENT_UPDATE_CHECK_ERROR_RE =
  /(?:update check timed out|timed?\s*out|\btimeout\b|\bETIMEDOUT\b|\bECONNRESET\b|\bECONNREFUSED\b|\bECONNABORTED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bENETDOWN\b|\bENETUNREACH\b|\bEHOSTDOWN\b|\bEHOSTUNREACH\b|\bos\s+error\s+(?:1005[0-5]|1005[78]|1006[0145]|1100[1-4])\b|network(?:\s+error)?|failed\s+to\s+fetch|fetch\s+failed|socket\s+hang\s+up|broken\s+pipe|unexpected\s+eof|tls\s+handshake|proxy\s+(?:connect|connection|error|failed)|dns\s+error|error\s+sending\s+request|connection\s+(?:reset|closed|refused|aborted|timed?\s*out)|temporarily\s+unavailable|rate[\s-]*limit(?:ed|ing)?|too\s+many\s+requests|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*)(?:403|408|429|500|502|503|504|52[0-6])\b|\b(?:502|503|504)\b)/i;

export function resolveUpdateCheckTimeoutMs(
  sourceIndex: number,
  totalSources: number,
  explicitTimeoutMs?: number,
): number {
  if (explicitTimeoutMs !== undefined) return explicitTimeoutMs;
  if (totalSources <= 1 || sourceIndex >= totalSources - 1) {
    return DEFAULT_FALLBACK_UPDATE_CHECK_TIMEOUT_MS;
  }
  return DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
}

export function shouldReportAppUpdateFailure(input: {
  readonly phase: AppUpdatePhase;
  readonly prevPhase: AppUpdatePhase;
  readonly version: string | null;
  readonly error: string | null;
  readonly manual: boolean;
}): boolean {
  if (input.phase !== "failed" || input.prevPhase === "failed") return false;
  const detail = input.error ?? "unknown update error";
  if (/abort|cancelled by user/i.test(detail)) return false;
  if (!input.manual && input.version === null && isTransientUpdateCheckError(detail)) {
    return false;
  }
  return true;
}

const UPDATE_OPERATION_IN_PROGRESS_RE =
  /\b(?:an update operation is already in progress|another download of this update is in progress)\b/i;

const SIGNATURE_ERROR_RE =
  /\b(?:ed25519|signature|public\s*key|sha-?256|checksum|digest|tamper(?:ed)?|untrusted|invalid\s+manifest|verification\s+failed)\b/i;

function labelForUpdaterUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === "github.com") return "GitHub Releases";
    return parsed.hostname;
  } catch {
    return url;
  }
}

export function resolveOrderedUpdaterSources(config?: UpdaterConfigLike | null): UpdaterSourceSpec[] {
  const sources: UpdaterSourceSpec[] = [];
  const mirrorUrl = typeof config?.channels?.mirror === "string" ? config.channels.mirror.trim() : "";
  if (mirrorUrl) {
    sources.push({
      id: "mirror",
      channel: "mirror",
      label: labelForUpdaterUrl(mirrorUrl),
      url: mirrorUrl,
    });
  }
  const primaryUrl = typeof config?.url === "string" ? config.url.trim() : "";
  if (primaryUrl) {
    sources.push({
      id: "github",
      label: labelForUpdaterUrl(primaryUrl),
      url: primaryUrl,
    });
  }
  return sources;
}


export function isSignatureVerificationError(err: unknown): boolean {
  const msg = errorText(err);
  return SIGNATURE_ERROR_RE.test(msg);
}

export function isUpdateOperationInProgressError(err: unknown): boolean {
  if (err == null) return false;
  return UPDATE_OPERATION_IN_PROGRESS_RE.test(errorText(err));
}

export function isTransientUpdateCheckError(err: unknown): boolean {
  if (err == null) return false;
  if (isAbort(err) || isSignatureVerificationError(err)) return false;
  return TRANSIENT_UPDATE_CHECK_ERROR_RE.test(errorText(err)) || isUpdateOperationInProgressError(err);
}

export function resolveNextUpdateRetryDelayMs(
  consecutiveTransientFailures: number,
  retryDelaysMs: readonly number[] = UPDATE_CHECK_FAST_RETRY_DELAYS_MS,
): number | null {
  if (!Number.isInteger(consecutiveTransientFailures) || consecutiveTransientFailures < 1) {
    return null;
  }
  const delay = retryDelaysMs[consecutiveTransientFailures - 1];
  return typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? delay : null;
}

export interface UpdateCheckScheduler {
  start(): void;
  stop(): void;
  clearPendingRetry(): void;
  resetRetryBurst(): void;
  noteCheckOutcome(state: Pick<AppUpdateState, "phase" | "version" | "error">): number | null;
}

export function createUpdateCheckScheduler(args: {
  readonly intervalMs: number;
  readonly firstCheckMs: number;
  readonly onCheck: () => void;
  readonly retryDelaysMs?: readonly number[];
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
}): UpdateCheckScheduler {
  const retryDelaysMs = args.retryDelaysMs ?? UPDATE_CHECK_FAST_RETRY_DELAYS_MS;
  const setTimeoutFn = args.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = args.clearTimeoutFn ?? clearTimeout;
  const setIntervalFn = args.setIntervalFn ?? setInterval;
  const clearIntervalFn = args.clearIntervalFn ?? clearInterval;

  let firstTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveTransientFailures = 0;

  const clearPendingRetry = () => {
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
  };

  const resetRetryBurst = () => {
    consecutiveTransientFailures = 0;
  };

  return {
    start() {
      if (pollTimer !== null) return;
      firstTimer = setTimeoutFn(() => {
        firstTimer = null;
        args.onCheck();
      }, args.firstCheckMs);
      pollTimer = setIntervalFn(() => {
        consecutiveTransientFailures = 0;
        clearPendingRetry();
        args.onCheck();
      }, args.intervalMs);
    },
    stop() {
      if (firstTimer !== null) {
        clearTimeoutFn(firstTimer);
        firstTimer = null;
      }
      if (pollTimer !== null) {
        clearIntervalFn(pollTimer);
        pollTimer = null;
      }
      clearPendingRetry();
      consecutiveTransientFailures = 0;
    },
    clearPendingRetry,
    resetRetryBurst,
    noteCheckOutcome(state) {
      clearPendingRetry();
      if (state.phase === "failed" && state.version === null && isTransientUpdateCheckError(state.error)) {
        consecutiveTransientFailures += 1;
        const delayMs = resolveNextUpdateRetryDelayMs(consecutiveTransientFailures, retryDelaysMs);
        if (delayMs !== null) {
          retryTimer = setTimeoutFn(() => {
            retryTimer = null;
            args.onCheck();
          }, delayMs);
        }
        return delayMs;
      }
      if (state.phase !== "checking" && state.phase !== "downloading" && state.phase !== "installing") {
        consecutiveTransientFailures = 0;
      }
      return null;
    },
  };
}

function createAbortError(): Error {
  const err = new Error("Update check aborted");
  err.name = "AbortError";
  return err;
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function createSingleFlightUpdateCheck(
  checkSource: (options?: { channel?: string }) => Promise<AppUpdateFound | null>,
): (options?: { channel?: string; signal?: AbortSignal }) => Promise<AppUpdateFound | null> {
  let inFlight: { channel: string; promise: Promise<AppUpdateFound | null> } | null = null;
  return async (options) => {
    const channelKey = options?.channel ?? "";
    const signal = options?.signal;
    while (inFlight !== null) {
      if (signal?.aborted) throw createAbortError();
      const current = inFlight;
      if (current.channel === channelKey) {
        return waitWithAbort(current.promise, signal);
      }
      await waitWithAbort(current.promise.catch(() => null), signal);
    }
    if (signal?.aborted) throw createAbortError();
    const raw = options?.channel ? checkSource({ channel: options.channel }) : checkSource();
    const entry = { channel: channelKey, promise: raw };
    inFlight = entry;
    void raw.finally(() => {
      if (inFlight === entry) inFlight = null;
    }).catch(() => {});
    return waitWithAbort(raw, signal);
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(`Update check timed out for ${label} after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function checkUpdateWithFallback(
  checkSource: (options?: { channel?: string; signal?: AbortSignal }) => Promise<AppUpdateFound | null>,
  options: {
    sources: readonly UpdaterSourceSpec[];
    timeoutMs?: number;
  },
): Promise<{ update: AppUpdateFound | null; source: UpdaterSourceSpec }> {
  const sources = options.sources;
  if (sources.length === 0) {
    const timeoutMs = resolveUpdateCheckTimeoutMs(0, 0, options.timeoutMs);
    const attemptAbort = new AbortController();
    const call = checkSource({ signal: attemptAbort.signal });
    void call.catch(() => {});
    const update = await withTimeout(call, timeoutMs, "default", () => attemptAbort.abort());
    return { update, source: { id: "default", label: "default", url: "" } };
  }
  let lastError: unknown;
  let pendingTimedOut: { promise: Promise<AppUpdateFound | null>; source: UpdaterSourceSpec } | null = null;
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    if (!source) continue;
    const timeoutMs = resolveUpdateCheckTimeoutMs(i, sources.length, options.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const invokeSource = (budgetMs: number) => {
      const attemptAbort = new AbortController();
      const call = source.channel
        ? checkSource({ channel: source.channel, signal: attemptAbort.signal })
        : checkSource({ signal: attemptAbort.signal });
      void call.catch(() => {});
      return {
        call,
        raced: withTimeout(call, budgetMs, source.label, () => attemptAbort.abort()),
      };
    };
    const firstAttempt = invokeSource(timeoutMs);
    try {
      const update = await firstAttempt.raced;
      return { update, source };
    } catch (err) {
      if (isAbort(err) || isSignatureVerificationError(err)) throw err;
      if (isUpdateOperationInProgressError(err) && pendingTimedOut !== null) {
        const waiting = pendingTimedOut;
        const remainingMs = Math.max(1, deadline - Date.now());
        let settledPriorError = false;
        try {
          const priorUpdate = await withTimeout(waiting.promise, remainingMs, source.label);
          pendingTimedOut = null;
          return { update: priorUpdate, source: waiting.source };
        } catch (waitErr) {
          if (/Update check timed out/i.test(errorText(waitErr))) {
            lastError = waitErr;
            continue;
          }
          pendingTimedOut = null;
          settledPriorError = true;
        }
        if (settledPriorError) {
          const retryAttempt = invokeSource(Math.max(1, deadline - Date.now()));
          try {
            const update = await retryAttempt.raced;
            return { update, source };
          } catch (retryErr) {
            if (isAbort(retryErr) || isSignatureVerificationError(retryErr)) throw retryErr;
            if (/Update check timed out/i.test(errorText(retryErr))) {
              pendingTimedOut = { promise: retryAttempt.call, source };
            }
            if (!isUpdateOperationInProgressError(retryErr) || lastError === undefined) {
              lastError = retryErr;
            }
            continue;
          }
        }
      }
      if (/Update check timed out/i.test(errorText(err))) {
        pendingTimedOut = { promise: firstAttempt.call, source };
      }
      if (!isUpdateOperationInProgressError(err) || lastError === undefined) {
        lastError = err;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(errorText(lastError));
}

const GH_LATEST_JSON_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/latest\.json$/i;

export interface ReleaseNotesBundle {
  notes: string | null;
  notesZh: string | null;
}

export async function fetchLatestManifestVersion(
  sources: readonly UpdaterSourceSpec[],
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<{ version: string; sourceId: string } | null> {
  const validSources = sources.filter((source) => typeof source.url === "string" && source.url.trim().length > 0);
  if (validSources.length === 0) return null;
  const settled = await Promise.allSettled(
    validSources.map(async (source) => {
      const res = await fetcher(source.url.trim(), { signal, cache: "no-store" });
      if (!res.ok) return null;
      const data = (await res.json()) as { version?: unknown };
      const version = typeof data.version === "string" ? data.version.trim() : "";
      if (!version) return null;
      return { version, sourceId: source.id };
    }),
  );
  let best: { version: string; sourceId: string } | null = null;
  for (const item of settled) {
    if (item.status !== "fulfilled" || !item.value) continue;
    if (!best || compareUpdateVersions(item.value.version, best.version) > 0) {
      best = item.value;
    }
  }
  return best;
}

export async function fetchReleaseNotesBundleForVersion(
  manifestUrls: string | readonly string[] | null | undefined,
  version: string,
  fetcher: typeof fetch = fetch,
): Promise<ReleaseNotesBundle | null> {
  if (!manifestUrls || !version) return null;
  const urls = (Array.isArray(manifestUrls) ? manifestUrls : [manifestUrls])
    .map((u) => (typeof u === "string" ? u.trim() : ""))
    .filter((u) => u.length > 0);
  if (urls.length === 0) return null;

  for (const manifestUrl of urls) {
    try {
      const manifestRes = await fetcher(manifestUrl);
      if (manifestRes.ok) {
        const data = (await manifestRes.json()) as { version?: unknown; notes?: unknown; notesZh?: unknown };
        if (typeof data.version === "string" && data.version && data.version !== version) continue;
        const notes = typeof data.notes === "string" && parseStructuredReleaseNotes(data.notes).length > 0 ? data.notes : null;
        const notesZh = nonEmptyNotes(data.notesZh);
        if (notes || notesZh) {
          return { notes, notesZh };
        }
      }
    } catch {
    }
  }

  for (const manifestUrl of urls) {
    const match = GH_LATEST_JSON_RE.exec(manifestUrl);
    if (!match) continue;
    const [, owner, repo, tag] = match;
    try {
      const releaseRes = await fetcher(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`);
      if (!releaseRes.ok) continue;
      const data = (await releaseRes.json()) as { body?: unknown };
      if (typeof data.body === "string" && parseStructuredReleaseNotes(data.body).length > 0) {
        return { notes: data.body, notesZh: null };
      }
    } catch {
    }
  }
  return null;
}

export async function fetchReleaseNotesForVersion(
  manifestUrls: string | readonly string[] | null | undefined,
  version: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  const bundle = await fetchReleaseNotesBundleForVersion(manifestUrls, version, fetcher);
  return bundle?.notes ?? null;
}

export {
  parseRequiredMinVersion,
  isVersionBelowMinimum,
  resolveOnboardingUpdateMode,
  type OnboardingUpdateMode,
} from "./onboarding-update-policy";
