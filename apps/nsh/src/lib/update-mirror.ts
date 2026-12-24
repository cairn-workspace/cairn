export const DEFAULT_UPDATE_MIRROR_BASE_URL = "https://dl.cairne.org";
export const DEFAULT_GITHUB_RELEASE_DOWNLOAD_BASE_URL =
  "https://github.com/cairn-workspace/cairn/releases/download";
export const DEFAULT_UPDATE_SOURCE_TIMEOUT_MS = 8_000;

const GH_MANIFEST_RE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/latest\.json$/i;
const MIRROR_MANIFEST_RE = /^https:\/\/[^/]+\/(nsh-[a-z0-9-]+)\/latest\.json$/i;

export class UpdateSignatureError extends Error {
  readonly source: string;

  constructor(source: string, message: string) {
    super(message);
    this.name = "UpdateSignatureError";
    this.source = source;
  }
}

export interface UpdateMirrorOptions {
  mirrorBaseUrl?: string | null;
  githubFallbackBaseUrl?: string | null;
}

export interface UpdateManifestPayload {
  version: string;
  notes?: string | null;
  pub_date?: string | null;
  platforms?: Record<string, unknown>;
}

export interface UpdateSourceAttempt {
  source: string;
  ok: boolean;
  timedOut: boolean;
  signatureFailed: boolean;
  error: string | null;
}

export interface FetchSignedManifestInput {
  sources: readonly string[];
  publicKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  verifySignature?: (rawManifest: string, signatureBase64: string, publicKeyBase64: string) => Promise<boolean>;
}

export interface FetchSignedManifestResult {
  source: string;
  rawManifest: string;
  signature: string;
  manifest: UpdateManifestPayload;
  attempts: UpdateSourceAttempt[];
}

export interface DualSourceCheckInput<T> {
  sources: readonly string[];
  checkSource: (source: string, signal: AbortSignal) => Promise<T>;
  timeoutMs?: number;
}

export interface DualSourceCheckResult<T> {
  source: string;
  result: T;
  attempts: UpdateSourceAttempt[];
}

function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function decodeBase64(input: string): Uint8Array | null {
  const cleaned = input.trim();
  if (!cleaned) return null;
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseManifestJson(raw: string): UpdateManifestPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const version = Reflect.get(parsed, "version");
  if (typeof version !== "string" || !version.trim()) return null;
  const notes = Reflect.get(parsed, "notes");
  const pubDate = Reflect.get(parsed, "pub_date");
  const platforms = Reflect.get(parsed, "platforms");
  return {
    version: version.trim(),
    notes: typeof notes === "string" ? notes : null,
    pub_date: typeof pubDate === "string" ? pubDate : null,
    ...(platforms && typeof platforms === "object" && !Array.isArray(platforms)
      ? { platforms: Object.fromEntries(Object.entries(platforms)) }
      : {}),
  };
}

export function resolveUpdateMirrorSources(
  configuredUrl: string | null | undefined,
  options: UpdateMirrorOptions = {},
): string[] {
  const trimmed = configuredUrl?.trim() ?? "";
  if (!trimmed) return [];
  const mirrorBase = trimTrailingSlash(options.mirrorBaseUrl ?? DEFAULT_UPDATE_MIRROR_BASE_URL);
  const ghMatch = GH_MANIFEST_RE.exec(trimmed);
  if (ghMatch) {
    const tag = ghMatch[3]!;
    const candidates = mirrorBase ? [`${mirrorBase}/${tag}/latest.json`, trimmed] : [trimmed];
    return [...new Set(candidates)];
  }
  const mirrorMatch = MIRROR_MANIFEST_RE.exec(trimmed);
  if (mirrorMatch) {
    const tag = mirrorMatch[1]!;
    const ghBase = trimTrailingSlash(options.githubFallbackBaseUrl ?? DEFAULT_GITHUB_RELEASE_DOWNLOAD_BASE_URL);
    const candidates = ghBase ? [trimmed, `${ghBase}/${tag}/latest.json`] : [trimmed];
    return [...new Set(candidates)];
  }
  return [trimmed];
}

export async function verifyEd25519ManifestSignature(
  rawManifest: string,
  signatureBase64: string,
  publicKeyBase64: string,
): Promise<boolean> {
  const rawKey = decodeBase64(publicKeyBase64);
  const sigBytes = decodeBase64(signatureBase64);
  if (!rawKey || rawKey.length !== 32 || !sigBytes || sigBytes.length !== 64) {
    return false;
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;
  try {
    const key = await subtle.importKey("raw", new Uint8Array(rawKey), { name: "Ed25519" }, false, ["verify"]);
    const payload = new TextEncoder().encode(rawManifest);
    return await subtle.verify("Ed25519", key, new Uint8Array(sigBytes), new Uint8Array(payload));
  } catch {
    return false;
  }
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetchImpl(url, { signal: controller.signal });
  } catch (err) {
    if (timedOut || isAbortLike(err)) {
      const timeoutError = new Error(`request timed out after ${timeoutMs}ms`);
      timeoutError.name = "TimeoutError";
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSignedManifestWithFallback(
  input: FetchSignedManifestInput,
): Promise<FetchSignedManifestResult> {
  const sources = [...new Set(input.sources.map((s) => s.trim()).filter(Boolean))];
  if (sources.length === 0) throw new Error("no update sources configured");
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_UPDATE_SOURCE_TIMEOUT_MS;
  const verify = input.verifySignature ?? verifyEd25519ManifestSignature;
  const attempts: UpdateSourceAttempt[] = [];
  let lastError: unknown = null;

  for (const source of sources) {
    try {
      const [manifestRes, sigRes] = await Promise.all([
        fetchWithTimeout(fetchImpl, source, timeoutMs),
        fetchWithTimeout(fetchImpl, `${source}.sig`, timeoutMs),
      ]);
      if (!manifestRes.ok) throw new Error(`manifest fetch failed (${manifestRes.status})`);
      if (!sigRes.ok) throw new UpdateSignatureError(source, `signature fetch failed (${sigRes.status})`);
      const [rawManifest, signature] = await Promise.all([manifestRes.text(), sigRes.text()]);
      const valid = await verify(rawManifest, signature.trim(), input.publicKey);
      if (!valid) throw new UpdateSignatureError(source, `Ed25519 signature verification failed for ${source}`);
      const manifest = parseManifestJson(rawManifest);
      if (!manifest) throw new Error(`invalid update manifest JSON from ${source}`);
      attempts.push({ source, ok: true, timedOut: false, signatureFailed: false, error: null });
      return { source, rawManifest, signature: signature.trim(), manifest, attempts };
    } catch (err) {
      lastError = err;
      attempts.push({
        source,
        ok: false,
        timedOut: isAbortLike(err),
        signatureFailed: err instanceof UpdateSignatureError,
        error: errorMessage(err),
      });
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new Error("all update sources failed");
}

export async function runDualSourceUpdateCheck<T>(
  input: DualSourceCheckInput<T>,
): Promise<DualSourceCheckResult<T>> {
  const sources = [...new Set(input.sources.map((s) => s.trim()).filter(Boolean))];
  if (sources.length === 0) throw new Error("no update sources configured");
  const timeoutMs = input.timeoutMs ?? DEFAULT_UPDATE_SOURCE_TIMEOUT_MS;
  const attempts: UpdateSourceAttempt[] = [];
  let lastError: unknown = null;

  for (const source of sources) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const result = await input.checkSource(source, controller.signal);
      attempts.push({ source, ok: true, timedOut: false, signatureFailed: false, error: null });
      return { source, result, attempts };
    } catch (err) {
      const isTimeout = timedOut || isAbortLike(err);
      lastError = isTimeout ? new Error(`update check timed out after ${timeoutMs}ms`) : err;
      attempts.push({
        source,
        ok: false,
        timedOut: isTimeout,
        signatureFailed: err instanceof UpdateSignatureError,
        error: errorMessage(lastError),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new Error("all update sources failed");
}
