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

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const ENCODED_UNSAFE = /%(?:2e|2f|5c|00)/i;
const URI_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const PRIVATE_NAME = /^(?:id_(?:rsa|ecdsa|ed25519|dsa)(?:\.|$)|(?:credentials?|secrets?)(?:\.|$)|.*\.(?:key|p12|pfx|pem)$)/i;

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
  return value.startsWith("/") || WINDOWS_DRIVE.test(value);
}

function hasUnsafeEncodingOrScheme(value: string): boolean {
  if (value.startsWith("~")) return true;
  if (URI_SCHEME.test(value) && !WINDOWS_DRIVE.test(value)) return true;
  if (ENCODED_UNSAFE.test(value)) return true;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded !== value && (hasControlChars(decoded) || decoded.includes("..") || decoded.includes("\\") || decoded.startsWith("/"))) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

function hasPrivateSegment(cleanPath: string): boolean {
  return cleanPath.split("/").some((part) => part.length > 0 && (WINDOWS_DEVICE.test(part) || PRIVATE_NAME.test(part)));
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

function cleanWorkspaceRoots(workspaceRoots: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of workspaceRoots) {
    const cleaned = normalizeCleanPath(raw.trim());
    if (!cleaned || !isAbsolutePath(cleaned) || hasControlChars(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export interface WorkspaceFileCandidate {
  root: string;
  path: string;
}

/**
 * Returns every lexically valid `(root, path)` candidate across all configured
 * workspace roots (supporting multi-repo projects) while rejecting traversal,
 * URI schemes, percent-encoded escapes, control chars, and private key names.
 */
export function resolveWorkspaceFileCandidates(
  rawPath: string,
  workspaceRoots: readonly string[],
): WorkspaceFileCandidate[] {
  if (typeof rawPath !== "string") return [];
  const trimmed = rawPath.trim();
  if (!trimmed || hasControlChars(trimmed) || hasUnsafeEncodingOrScheme(trimmed)) return [];
  const roots = cleanWorkspaceRoots(workspaceRoots);
  if (roots.length === 0) return [];

  const normalized = normalizeCleanPath(trimmed);
  if (!normalized || hasPrivateSegment(normalized)) return [];

  if (isAbsolutePath(trimmed)) {
    return roots
      .filter((root) => isWithinRoot(normalized, root))
      .map((root) => ({ root, path: normalized }));
  }

  const candidates: WorkspaceFileCandidate[] = [];
  for (const root of roots) {
    const joined = normalizeCleanPath(`${root}/${normalized}`);
    if (joined && isWithinRoot(joined, root)) {
      candidates.push({ root, path: joined });
    }
  }
  return candidates;
}

export function resolveWorkspaceFilePath(rawPath: string, workspaceRoots: readonly string[]): string | null {
  return resolveWorkspaceFileCandidates(rawPath, workspaceRoots)[0]?.path ?? null;
}

/**
 * Returns a normalized relative path suitable for the server workspace file API
 * (`POST /api/conversations/:id/messages/:messageId/file`), or `null` if unsafe.
 */
export function normalizeServerWorkspacePath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 1024 || hasControlChars(trimmed) || hasUnsafeEncodingOrScheme(trimmed)) {
    return null;
  }
  if (isAbsolutePath(trimmed) || trimmed.includes("\\")) return null;
  const normalized = normalizeCleanPath(trimmed);
  if (!normalized || isAbsolutePath(normalized) || hasPrivateSegment(normalized)) return null;
  return normalized;
}

export interface SymlinkFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  readlink(path: string): Promise<string>;
}

const MAX_SYMLINK_HOPS = 24;

function resolveNormalizedSegments(baseParts: readonly string[], rawSegments: readonly string[]): string[] | null {
  const out = [...baseParts];
  for (const part of rawSegments) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      else return null;
    } else {
      out.push(part);
    }
  }
  return out;
}

/**
 * Resolves all symlinks along `inputPath` using `lstat`/`readlink` (compatible
 * with `nsh`'s `fs/promises`, which omits `realpath`). Guards against symlink
 * loops and returns the canonical absolute path or `null`.
 */
export async function canonicalizeWorkspacePath(inputPath: string, fs: SymlinkFs): Promise<string | null> {
  const slash = inputPath.replace(/\\/g, "/");
  const drive = /^[A-Za-z]:\//.exec(slash)?.[0] ?? "";
  const isAbs = drive.length > 0 || slash.startsWith("/");
  if (!isAbs) return null;
  const body = drive ? slash.slice(drive.length) : slash.slice(1);
  const queue = body.split("/").filter((part) => part.length > 0 && part !== ".");
  const resolved: string[] = [];
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0) resolved.pop();
      else return null;
      continue;
    }
    const nextParts = [...resolved, part];
    const current = drive ? `${drive}${nextParts.join("/")}` : `/${nextParts.join("/")}`;
    let info: { isSymbolicLink(): boolean };
    try {
      info = await fs.lstat(current);
    } catch {
      return null;
    }
    if (!info.isSymbolicLink()) {
      resolved.push(part);
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return null;
    let target: string;
    try {
      target = (await fs.readlink(current)).replace(/\\/g, "/");
    } catch {
      return null;
    }
    const targetDrive = /^[A-Za-z]:\//.exec(target)?.[0] ?? "";
    if (targetDrive && targetDrive !== drive) return null;
    const targetIsAbs = targetDrive.length > 0 || target.startsWith("/");
    const targetBody = targetDrive ? target.slice(targetDrive.length) : targetIsAbs ? target.slice(1) : target;
    const targetParts = targetBody.split("/").filter((seg) => seg.length > 0 && seg !== ".");
    if (targetIsAbs) {
      resolved.length = 0;
      queue.unshift(...targetParts);
    } else {
      const merged = resolveNormalizedSegments(resolved, targetParts);
      if (!merged) return null;
      resolved.length = 0;
      queue.unshift(...merged);
    }
  }

  return drive ? `${drive}${resolved.join("/")}` : `/${resolved.join("/")}`;
}

/**
 * Resolves `rawPath` across all `workspaceRoots` and verifies via `lstat`/
 * `readlink` canonicalization that the target remains strictly inside its
 * canonical root (blocking file/directory symlink escapes and symlink loops).
 */
export async function resolveWorkspaceFileWithRealpath(
  rawPath: string,
  workspaceRoots: readonly string[],
  fs: SymlinkFs,
): Promise<WorkspaceFileCandidate | null> {
  const candidates = resolveWorkspaceFileCandidates(rawPath, workspaceRoots);
  if (candidates.length === 0) return null;
  const realRootCache = new Map<string, string | null>();
  for (const candidate of candidates) {
    let realRoot = realRootCache.get(candidate.root);
    if (realRoot === undefined) {
      realRoot = await canonicalizeWorkspacePath(candidate.root, fs);
      realRootCache.set(candidate.root, realRoot);
    }
    if (!realRoot) continue;
    const realCandidate = await canonicalizeWorkspacePath(candidate.path, fs);
    if (realCandidate && isWithinRoot(realCandidate, realRoot) && !hasPrivateSegment(realCandidate)) {
      return { root: realRoot, path: realCandidate };
    }
  }
  return null;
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
