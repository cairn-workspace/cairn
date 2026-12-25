export type AppUpdatePhase = "idle" | "checking" | "downloading" | "ready" | "installing" | "failed";

export interface AppUpdateFound {
  version: string;
  notes?: string | null;
  canInstall: boolean;
}

export interface AppUpdateProgress {
  received: number;
  total?: number | null;
}

export interface AppUpdateApi {
  check(): Promise<AppUpdateFound | null>;
  download(onProgress: (progress: AppUpdateProgress) => void, signal: AbortSignal): Promise<void>;
  installAndRestart(): Promise<void>;
  installOnQuit(): Promise<void>;
}

export interface AppUpdateState {
  phase: AppUpdatePhase;
  version: string | null;
  notes: string | null;
  progress: number | null;
  error: string | null;
}

export const IDLE_APP_UPDATE: AppUpdateState = {
  phase: "idle",
  version: null,
  notes: null,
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

export const RELEASE_PREVIEW_URL = "https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview";
export const RELEASE_CANARY_URL = "https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary";

export function resolveReleaseChannelLabel(updaterUrl?: string | null): "Canary" | "Preview" {
  return updaterUrl && updaterUrl.includes("/nsh-canary/") ? "Canary" : "Preview";
}

export function resolveReleasePageUrl(updaterUrl?: string | null): string {
  return resolveReleaseChannelLabel(updaterUrl) === "Canary" ? RELEASE_CANARY_URL : RELEASE_PREVIEW_URL;
}

export type ReleaseNoteKind = "highlights" | "new" | "improved" | "fixed" | "other";

export interface ReleaseNoteItem {
  topic?: string;
  separator?: ":" | "：";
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
  { re: /^###\s+(?:highlights\b|亮点)/i, kind: "highlights", zh: "亮点", en: "Highlights" },
  { re: /^###\s+(?:new\b|added\b|新增)/i, kind: "new", zh: "新增", en: "New" },
  { re: /^###\s+(?:improvements?\b|improved\b|changed\b|优化|改进)/i, kind: "improved", zh: "优化", en: "Improvements" },
  { re: /^###\s+(?:fix(?:es|ed)?\b|修复)/i, kind: "fixed", zh: "修复", en: "Fixes" },
];

const EMPTY_SUMMARY_RE = /\b0\s+user-facing\s+update\(s\)/i;

function splitPrTag(raw: string): ReleaseNoteItem {
  const cleaned = raw.replace(/^\s*[-*•]\s+/, "").trim();
  const prMatch = cleaned.match(/\s*\((#\d+)\)\s*$/);
  const pr = prMatch?.[1];
  const body = prMatch ? cleaned.slice(0, prMatch.index).trim() : cleaned;
  const boldTopic = body.match(/^\*\*([^*]+?)([:：])\*\*\s+([\s\S]+)$/);
  if (boldTopic) {
    return {
      topic: boldTopic[1]!.trim(),
      separator: boldTopic[2] as ":" | "：",
      text: boldTopic[3]!.trim(),
      ...(pr ? { pr } : {}),
    };
  }
  const plainTopic = body.match(/^([A-Za-z][A-Za-z0-9 .+\-/]{1,24}|[\u4e00-\u9fa5A-Za-z0-9]{2,12})([:：])\s+([\s\S]+)$/);
  if (plainTopic && !/^https?$/i.test(plainTopic[1]!)) {
    return {
      topic: plainTopic[1]!.trim(),
      separator: plainTopic[2] as ":" | "：",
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
      if (!/^cairn\s+(canary|preview|stable)\b/i.test(candidate)) headline = candidate;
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
    .replace(/^\s*#+\s*(?:install|first launch|安装|首次启动)[\s\S]*$/gim, "")
    .replace(/^\s*Full history:.*$/gim, "")
    .trim();
}

function pickLanguageBlock(markdown: string, isZh: boolean): string {
  const blocks = new Map<string, string[]>();
  let lang: "zh" | "en" | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s*中文说明\s*$/.test(line.trim())) {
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
      if (/^(?:例行维护构建|maintenance rebuild)/i.test(item.text)) continue;
      if (!current) {
        current = { kind: "other", label: isZh ? "更新内容" : "Changes", items: [] };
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
      if (version && pct) return `正在下载 ${version} · ${pct}`;
      if (version) return `正在下载 ${version}…`;
      return pct ? `正在下载更新 · ${pct}` : "正在下载更新…";
    case "ready":
      return version ? `重启并更新到 ${version}` : "重启并更新";
    case "installing":
      return version ? `正在重启并更新到 ${version}…` : "正在重启并更新…";
    case "failed":
      return state.error ? `更新失败：${state.error}（点击重试）` : "更新失败，点击重试";
    case "checking":
      return "正在检查更新…";
    case "idle":
      return "检查更新";
  }
}

export function appUpdateSettingsSummary(state: AppUpdateState): AppUpdateSettingsSummary {
  const version = state.version;
  const pct = formatUpdatePercent(state.progress);
  switch (state.phase) {
    case "checking":
      return {
        detail: "正在检查新版本…",
        actionLabel: "检查中…",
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
            ? `正在下载新版本 ${version}（${pct}）`
            : `正在下载新版本 ${version}…`
          : pct
            ? `正在下载新版本（${pct}）`
            : "正在下载新版本…",
        actionLabel: pct ? `下载中 ${pct}` : "下载中…",
        tone: "accent",
        busy: true,
        primary: false,
        canRelaunch: false,
        showProgress: true,
      };
    case "ready":
      return {
        detail: version ? `新版本 ${version} 已就绪，重启后立即生效` : "新版本已就绪，重启后立即生效",
        actionLabel: "重启并更新",
        tone: "accent",
        busy: false,
        primary: true,
        canRelaunch: true,
        showProgress: false,
      };
    case "installing":
      return {
        detail: version ? `正在重启并更新到 ${version}…` : "正在重启并更新…",
        actionLabel: "重启中…",
        tone: "accent",
        busy: true,
        primary: true,
        canRelaunch: false,
        showProgress: false,
      };
    case "failed":
      return {
        detail: state.error ? `更新失败：${state.error}` : "更新失败",
        actionLabel: "重试",
        tone: "error",
        busy: false,
        primary: false,
        canRelaunch: false,
        showProgress: false,
      };
    case "idle":
      return {
        detail: null,
        actionLabel: "检查更新…",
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

export function createAppUpdateController(api: AppUpdateApi, publish: (state: AppUpdateState) => void) {
  let state = IDLE_APP_UPDATE;
  let busy = false;
  let download: AbortController | null = null;

  const set = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch };
    publish(state);
  };

  const clear = () =>
    set({ phase: "idle", version: null, notes: null, progress: null, error: null });

  async function check(): Promise<void> {
    if (busy) return;
    busy = true;
    const waiting = state.phase === "ready" ? state.version : null;
    if (!waiting) set({ phase: "checking", error: null, progress: null });
    try {
      const found = await api.check();
      if (!found || !found.canInstall) {
        clear();
        return;
      }
      if (found.version === waiting) return;
      set({ phase: "downloading", version: found.version, notes: found.notes ?? null, progress: null, error: null });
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
          return;
        }
        throw err;
      } finally {
        download = null;
      }
      await api.installOnQuit();
      set({ phase: "ready", progress: 1, error: null });
    } catch (err) {
      if (!waiting || state.phase !== "ready") set({ phase: "failed", error: errorText(err) });
    } finally {
      busy = false;
    }
  }

  async function relaunch(): Promise<void> {
    if (busy || state.phase !== "ready") return;
    busy = true;
    set({ phase: "installing", error: null });
    try {
      await api.installAndRestart();
    } catch (err) {
      busy = false;
      set({ phase: "failed", error: errorText(err) });
    }
  }

  function cancel(): void {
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Update check timed out for ${label} after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function checkUpdateWithFallback(
  checkSource: (options?: { channel?: string }) => Promise<AppUpdateFound | null>,
  options: {
    sources: readonly UpdaterSourceSpec[];
    timeoutMs?: number;
  },
): Promise<{ update: AppUpdateFound | null; source: UpdaterSourceSpec }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
  const sources = options.sources;
  if (sources.length === 0) {
    const update = await withTimeout(checkSource(), timeoutMs, "default");
    return { update, source: { id: "default", label: "default", url: "" } };
  }
  let lastError: unknown;
  for (const source of sources) {
    try {
      const call = source.channel ? checkSource({ channel: source.channel }) : checkSource();
      const update = await withTimeout(call, timeoutMs, source.label);
      return { update, source };
    } catch (err) {
      if (isAbort(err) || isSignatureVerificationError(err)) {
        throw err;
      }
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(errorText(lastError));
}

const GH_LATEST_JSON_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/latest\.json$/i;

export async function fetchReleaseNotesForVersion(
  manifestUrls: string | readonly string[] | null | undefined,
  version: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  if (!manifestUrls || !version) return null;
  const urls = (Array.isArray(manifestUrls) ? manifestUrls : [manifestUrls])
    .map((u) => (typeof u === "string" ? u.trim() : ""))
    .filter((u) => u.length > 0);
  if (urls.length === 0) return null;

  for (const manifestUrl of urls) {
    try {
      const manifestRes = await fetcher(manifestUrl);
      if (manifestRes.ok) {
        const data = (await manifestRes.json()) as { version?: unknown; notes?: unknown };
        if (typeof data.version === "string" && data.version && data.version !== version) continue;
        if (typeof data.notes === "string" && parseStructuredReleaseNotes(data.notes).length > 0) {
          return data.notes;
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
        return data.body;
      }
    } catch {
    }
  }
  return null;
}

const MIN_REQUIRED_VERSION_RE = /(?:minRequiredVersion|min-required-version)\s*[:=]\s*v?(\d+\.\d+\.\d+)/i;

function parseSemver3(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function parseRequiredMinVersion(notes?: string | null): string | null {
  if (!notes) return null;
  const match = MIN_REQUIRED_VERSION_RE.exec(notes);
  return match ? match[1] : null;
}

export function isVersionBelowMinimum(current: string, minRequired?: string | null): boolean {
  const cur = parseSemver3(current);
  const req = parseSemver3(minRequired);
  if (!cur || !req) return false;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] !== req[i]) return cur[i] < req[i];
  }
  return false;
}

export type OnboardingUpdateMode = "hidden" | "mandatory-banner" | "post-onboarding-ready";

export function resolveOnboardingUpdateMode(input: {
  onboardingActive: boolean;
  phase: AppUpdatePhase;
  currentVersion: string;
  nextVersion: string | null;
  notes: string | null;
}): OnboardingUpdateMode {
  if (input.phase !== "ready" && input.phase !== "installing") {
    return "hidden";
  }
  if (!input.nextVersion) {
    return "hidden";
  }
  if (!input.onboardingActive) {
    return "post-onboarding-ready";
  }
  const minRequired = parseRequiredMinVersion(input.notes);
  return isVersionBelowMinimum(input.currentVersion, minRequired) ? "mandatory-banner" : "hidden";
}
