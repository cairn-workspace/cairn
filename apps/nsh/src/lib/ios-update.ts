const RELEASE_PREVIEW_URL = 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview';
const RELEASE_CANARY_URL = 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary';

function resolveReleasePageUrl(manifestUrl?: string | null): string {
  return manifestUrl && manifestUrl.includes('/nsh-canary/')
    ? RELEASE_CANARY_URL
    : RELEASE_PREVIEW_URL;
}

const SEMVER_PARTS_RE = /^v?(\d+)\.(\d+)\.(\d+)/;

export interface LatestReleaseManifest {
  version: string;
  notes: string | null;
  pubDate: string | null;
}

export type IosUpdateStatus = 'up-to-date' | 'update-available' | 'error';

export interface IosUpdateCheckResult {
  status: IosUpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  notes: string | null;
  releasePageUrl: string;
  altStoreSourceUrl: string;
  error: string | null;
}

export interface IosUpdateSettingsSummary {
  detail: string;
  actionLabel: string;
  actionUrl: string;
  tone: 'muted' | 'accent' | 'error';
  hasUpdate: boolean;
}

export interface CheckIosReleaseUpdateInput {
  currentVersion: string;
  manifestUrl: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const match = SEMVER_PARTS_RE.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareAppVersions(current: string, latest: string): -1 | 0 | 1 {
  const left = parseSemverTuple(current);
  const right = parseSemverTuple(latest);
  if (!left || !right) return 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

export function resolveAltStoreSourceUrl(manifestUrl?: string | null): string {
  const fallback =
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/altstore-source.json';
  if (!manifestUrl) return fallback;
  if (manifestUrl.endsWith('/latest.json')) {
    return `${manifestUrl.slice(0, -'/latest.json'.length)}/altstore-source.json`;
  }
  return fallback;
}

function readStringField(obj: object, key: string): string | null {
  if (!(key in obj)) return null;
  const value = Reflect.get(obj, key);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function parseLatestReleaseManifest(raw: unknown): LatestReleaseManifest | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = readStringField(raw, 'version');
  if (!version || parseSemverTuple(version) === null) return null;
  const notes = readStringField(raw, 'notes');
  const pubDate = readStringField(raw, 'pub_date');
  return { version, notes, pubDate };
}

export async function checkIosReleaseUpdate(
  input: CheckIosReleaseUpdateInput,
): Promise<IosUpdateCheckResult> {
  const releasePageUrl = resolveReleasePageUrl(input.manifestUrl);
  const altStoreSourceUrl = resolveAltStoreSourceUrl(input.manifestUrl);
  const runFetch = input.fetchImpl ?? fetch;
  try {
    const response = await runFetch(input.manifestUrl, {
      headers: { accept: 'application/json' },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      return {
        status: 'error',
        currentVersion: input.currentVersion,
        latestVersion: null,
        notes: null,
        releasePageUrl,
        altStoreSourceUrl,
        error: `release check failed (${response.status})`,
      };
    }
    const manifest = parseLatestReleaseManifest(await response.json());
    if (!manifest) {
      return {
        status: 'error',
        currentVersion: input.currentVersion,
        latestVersion: null,
        notes: null,
        releasePageUrl,
        altStoreSourceUrl,
        error: 'invalid release manifest',
      };
    }
    const hasUpdate = compareAppVersions(input.currentVersion, manifest.version) < 0;
    return {
      status: hasUpdate ? 'update-available' : 'up-to-date',
      currentVersion: input.currentVersion,
      latestVersion: manifest.version,
      notes: manifest.notes,
      releasePageUrl,
      altStoreSourceUrl,
      error: null,
    };
  } catch (err) {
    return {
      status: 'error',
      currentVersion: input.currentVersion,
      latestVersion: null,
      notes: null,
      releasePageUrl,
      altStoreSourceUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function iosUpdateSettingsSummary(result: IosUpdateCheckResult): IosUpdateSettingsSummary {
  switch (result.status) {
    case 'update-available':
      return {
        detail: result.latestVersion
          ? `New version ${result.latestVersion} available (installed ${result.currentVersion})`
          : `New version available (installed ${result.currentVersion})`,
        actionLabel: 'Open Release',
        actionUrl: result.releasePageUrl,
        tone: 'accent',
        hasUpdate: true,
      };
    case 'up-to-date':
      return {
        detail: `Up to date (${result.currentVersion})`,
        actionLabel: 'View Releases',
        actionUrl: result.releasePageUrl,
        tone: 'muted',
        hasUpdate: false,
      };
    case 'error':
      return {
        detail: result.error ? `Update check failed: ${result.error}` : 'Update check failed',
        actionLabel: 'Open Releases',
        actionUrl: result.releasePageUrl,
        tone: 'error',
        hasUpdate: false,
      };
  }
}
