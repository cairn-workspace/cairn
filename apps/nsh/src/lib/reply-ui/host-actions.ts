export interface OpenFileOptions {
  line?: number;
  endLine?: number;
}

export type ReplyToastTone = "ok" | "info" | "warn" | "error";

export interface ReplyHostActions {
  draft(text: string): void;
  send?(text: string): void;
  copy?(text: string): void;
  openFile?(path: string, options?: OpenFileOptions): void;
  openTask?(todoId: string): void;
  download?(filename: string, content: string): void;
  toast?(message: string, tone?: ReplyToastTone): void;
  openPreview?(target: string): void;
}

export const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_TOAST_CHARS = 240;
export const MAX_PREVIEW_FILE_BYTES = 2 * 1024 * 1024;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function hasControlChars(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

export function normalizeLineRange(options?: OpenFileOptions | null): OpenFileOptions | undefined {
  if (!options || typeof options !== "object") return undefined;
  const rawLine = options.line;
  if (typeof rawLine !== "number" || !Number.isFinite(rawLine) || rawLine < 1) return undefined;
  const line = Math.floor(rawLine);
  const rawEnd = options.endLine;
  const endLine =
    typeof rawEnd === "number" && Number.isFinite(rawEnd) && rawEnd >= 1
      ? Math.max(line, Math.floor(rawEnd))
      : undefined;
  return endLine !== undefined ? { line, endLine } : { line };
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function normalizeCleanPath(value: string): string | null {
  const slash = value.replace(/\\/g, "/");
  const abs = slash.startsWith("/");
  const drive = /^[A-Za-z]:\//.exec(slash)?.[0] ?? "";
  const body = drive ? slash.slice(drive.length) : abs ? slash.slice(1) : slash;
  const parts: string[] = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  if (drive) return `${drive}${parts.join("/")}`;
  return abs ? `/${parts.join("/")}` : parts.join("/");
}

function isWithinRoot(candidate: string, root: string): boolean {
  const normRoot = root.endsWith("/") ? root.slice(0, -1) : root;
  if (!normRoot) return false;
  return candidate.startsWith(`${normRoot}/`);
}

export function resolveWorkspaceFilePath(rawPath: string, workspaceRoots: readonly string[]): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  const cleanRoots = workspaceRoots
    .map((root) => normalizeCleanPath(root.trim()))
    .filter((root): root is string => Boolean(root && isAbsolutePath(root) && !hasControlChars(root)));
  if (cleanRoots.length === 0) return null;

  const normalized = normalizeCleanPath(trimmed);
  if (!normalized) return null;

  if (isAbsolutePath(trimmed)) {
    return cleanRoots.some((root) => isWithinRoot(normalized, root)) ? normalized : null;
  }

  const primaryRoot = cleanRoots[0]!;
  const joined = normalizeCleanPath(`${primaryRoot}/${normalized}`);
  return joined && isWithinRoot(joined, primaryRoot) ? joined : null;
}

export function sanitizeDownloadInput(
  rawFilename: string,
  content: string,
): { filename: string; content: string } | null {
  if (typeof rawFilename !== "string" || typeof content !== "string") return null;
  if (Buffer.byteLength(content, "utf8") > MAX_DOWNLOAD_BYTES) return null;
  const base =
    rawFilename
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .split(/[\\/]+/)
      .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
      .at(-1) ?? "";
  const cleaned = base
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return { filename: cleaned || "export.txt", content };
}

const TONE_MAP: Record<string, ReplyToastTone> = {
  ok: "ok",
  success: "ok",
  good: "ok",
  info: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  bad: "error",
};

export function sanitizeToastInput(
  rawMessage: string,
  rawTone?: string,
): { message: string; tone: ReplyToastTone } | null {
  if (typeof rawMessage !== "string") return null;
  const cleaned = rawMessage
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const message = cleaned.slice(0, MAX_TOAST_CHARS);
  const tone = (rawTone ? TONE_MAP[rawTone.trim().toLowerCase()] : undefined) ?? "info";
  return { message, tone };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function workspaceFilePreviewHtml(text: string, range?: OpenFileOptions): string {
  const lines = text.split("\n");
  const start = range?.line ?? -1;
  const end = range?.endLine ?? start;
  const rows = lines
    .map((line, index) => {
      const num = index + 1;
      const hit = start >= 1 && num >= start && num <= end;
      return `<div class="${hit ? "ln hl" : "ln"}"><span class="no">${num}</span><span class="tx">${escapeHtml(line) || " "}</span></div>`;
    })
    .join("");
  return `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{margin:0;padding:12px 0;font:12.5px/1.6 ui-monospace,Menlo,monospace}.ln{display:flex;padding:0 16px}.ln.hl{background:rgba(37,125,224,0.14)}.no{width:44px;flex:none;opacity:0.45;user-select:none;text-align:right;padding-right:12px}.tx{white-space:pre-wrap;overflow-wrap:anywhere;flex:1}</style><body>${rows}</body>`;
}
