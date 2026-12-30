const GENERIC_STEMS = new Set([
  "",
  "blob",
  "image",
  "pasted",
  "paste",
  "pasted-image",
  "pasted_image",
  "pasted image",
  "clipboard",
  "clipboard-image",
  "clipboard_image",
  "clipboard image",
  "screenshot",
  "untitled",
]);

const GENERIC_NUMBERED_RE = /^(?:image|pasted|paste|pasted[-_\s]image|clipboard|clipboard[-_\s]image|blob|untitled)(?:[-_\s]?\(\d+\)|[-_\s]\d+)?$/i;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "text/csv": "csv",
};

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "heic",
  "heif",
  "bmp",
  "tiff",
  "avif",
  "svg",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatTimestamp(now?: Date | number): string {
  const d = now instanceof Date ? now : typeof now === "number" ? new Date(now) : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${safe.getFullYear()}${pad2(safe.getMonth() + 1)}${pad2(safe.getDate())}-${pad2(safe.getHours())}${pad2(safe.getMinutes())}${pad2(safe.getSeconds())}`;
}

function splitBaseAndExt(fileName: string): { stem: string; ext: string } {
  const base = fileName.replace(/^.*[/\\]/, "").trim();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return { stem: base, ext: "" };
  }
  const ext = base.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) {
    return { stem: base, ext: "" };
  }
  return { stem: base.slice(0, dot), ext };
}

function resolveExtension(rawExt: string, mime: string | null | undefined): string {
  if (rawExt) return rawExt;
  const cleanMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanMime in MIME_TO_EXT) return MIME_TO_EXT[cleanMime]!;
  if (cleanMime.startsWith("image/")) {
    const sub = cleanMime.slice("image/".length).replace(/[^a-z0-9]/g, "");
    return sub || "png";
  }
  return "png";
}

function isGenericPastedStem(stem: string): boolean {
  const normalized = stem.trim().toLowerCase();
  if (GENERIC_STEMS.has(normalized)) return true;
  return GENERIC_NUMBERED_RE.test(normalized);
}

function dedupeFileName(stem: string, ext: string, existingNames?: Iterable<string>): string {
  const suffix = ext ? `.${ext}` : "";
  const candidate = `${stem}${suffix}`;
  if (!existingNames) return candidate;
  const taken = new Set<string>();
  for (const name of existingNames) {
    taken.add(name.trim().toLowerCase());
  }
  if (!taken.has(candidate.toLowerCase())) return candidate;
  for (let i = 2; i < 10_000; i += 1) {
    const next = `${stem}-${i}${suffix}`;
    if (!taken.has(next.toLowerCase())) return next;
  }
  return `${stem}-${Date.now()}${suffix}`;
}

export function normalizePastedFileName(
  rawName: string | null | undefined,
  mime: string | null | undefined,
  now?: Date | number,
  existingNames?: Iterable<string>,
): string {
  const trimmed = (rawName ?? "").trim();
  const { stem, ext: rawExt } = splitBaseAndExt(trimmed);
  if (trimmed.length > 0 && !isGenericPastedStem(stem)) {
    return trimmed.replace(/^.*[/\\]/, "");
  }
  const ext = resolveExtension(rawExt, mime);
  const cleanMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const isImage = cleanMime === "" || cleanMime.startsWith("image/") || IMAGE_EXTS.has(ext);
  const prefix = isImage ? "screenshot" : "pasted";
  const baseStem = `${prefix}-${formatTimestamp(now)}`;
  return dedupeFileName(baseStem, ext, existingNames);
}

function sanitizeTargetStem(targetFileName: string | null | undefined): string {
  const { stem } = splitBaseAndExt(targetFileName ?? "");
  const cleaned = stem
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cleaned || "annotation";
}

export function formatAnnotationCropFileName(
  targetFileName: string | null | undefined,
  noteNumber: number,
  now?: Date | number,
): string {
  const safeNum = Number.isFinite(noteNumber) && noteNumber > 0 ? Math.floor(noteNumber) : 1;
  const stem = sanitizeTargetStem(targetFileName);
  return `${stem}-note-${safeNum}-${formatTimestamp(now)}.png`;
}
