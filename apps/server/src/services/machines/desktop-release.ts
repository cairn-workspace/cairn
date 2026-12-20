export const DESKTOP_RELEASE_SUCCESS_TTL_MS = 5 * 60_000;
export const DESKTOP_RELEASE_ERROR_TTL_MS = 60_000;

const DESKTOP_RELEASE_FETCH_TIMEOUT_MS = 4_000;
const DEFAULT_DESKTOP_RELEASE_REPO = 'xiechimon/cairn';
const DEFAULT_DESKTOP_RELEASE_API_BASE = 'https://api.github.com';
const DESKTOP_RELEASE_TAG = 'desktop-preview';
const FALLBACK_RELEASE_URL = `https://github.com/xiechimon/cairn/releases/tag/${DESKTOP_RELEASE_TAG}`;

export interface DesktopReleaseAsset {
  name: string;
  url: string;
  size?: number;
}

export interface DesktopReleaseInfo {
  available: boolean;
  tag: string | null;
  version: string | null;
  publishedAt: string | null;
  releaseUrl: string;
  assets: DesktopReleaseAsset[];
}

export interface DesktopReleaseReaderOptions {
  successTtlMs?: number;
  errorTtlMs?: number;
  now?: () => number;
  fetchFn?: typeof fetch;
}

interface CacheEntry {
  readonly info: DesktopReleaseInfo;
  readonly cachedAt: number;
  readonly ttlMs: number;
  readonly fetchFn: typeof fetch;
}

interface InFlightEntry {
  readonly fetchFn: typeof fetch;
  readonly promise: Promise<DesktopReleaseInfo>;
}

function unavailableRelease(): DesktopReleaseInfo {
  return {
    available: false,
    tag: null,
    version: null,
    publishedAt: null,
    releaseUrl: FALLBACK_RELEASE_URL,
    assets: [],
  };
}

function cloneRelease(info: DesktopReleaseInfo): DesktopReleaseInfo {
  return {
    ...info,
    assets: info.assets.map((asset) => ({ ...asset })),
  };
}

export function createDesktopReleaseReader(
  opts?: DesktopReleaseReaderOptions,
): (env?: NodeJS.ProcessEnv) => Promise<DesktopReleaseInfo> {
  const successTtlMs = opts?.successTtlMs ?? DESKTOP_RELEASE_SUCCESS_TTL_MS;
  const errorTtlMs = opts?.errorTtlMs ?? DESKTOP_RELEASE_ERROR_TTL_MS;
  const now = opts?.now ?? Date.now;
  const entries = new Map<string, CacheEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  const generations = new Map<string, number>();

  return async (env: NodeJS.ProcessEnv = process.env): Promise<DesktopReleaseInfo> => {
    const repo = env.CAIRN_DESKTOP_RELEASE_REPO?.trim() || DEFAULT_DESKTOP_RELEASE_REPO;
    const apiBase = env.CAIRN_DESKTOP_RELEASE_API_BASE?.trim() || DEFAULT_DESKTOP_RELEASE_API_BASE;
    const key = `${apiBase}\0${repo}`;
    const activeFetch = opts?.fetchFn ?? globalThis.fetch;
    const current = now();

    const cached = entries.get(key);
    if (
      cached !== undefined &&
      cached.fetchFn === activeFetch &&
      current >= cached.cachedAt &&
      current - cached.cachedAt < cached.ttlMs
    ) {
      return cloneRelease(cached.info);
    }

    const running = inFlight.get(key);
    if (running !== undefined && running.fetchFn === activeFetch) {
      return cloneRelease(await running.promise);
    }

    const runGeneration = (generations.get(key) ?? 0) + 1;
    generations.set(key, runGeneration);

    const cacheResult = (info: DesktopReleaseInfo, ttlMs: number): DesktopReleaseInfo => {
      if (generations.get(key) === runGeneration) {
        entries.set(key, { info, cachedAt: now(), ttlMs, fetchFn: activeFetch });
      }
      return info;
    };

    const promise = (async (): Promise<DesktopReleaseInfo> => {
      try {
        const res = await activeFetch(
          `${apiBase}/repos/${repo}/releases/tags/${DESKTOP_RELEASE_TAG}`,
          {
            headers: { accept: 'application/vnd.github+json', 'user-agent': 'cairn-server' },
            signal: AbortSignal.timeout(DESKTOP_RELEASE_FETCH_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return cacheResult(unavailableRelease(), errorTtlMs);
        }
        const data = (await res.json()) as {
          tag_name?: string;
          name?: string;
          published_at?: string;
          html_url?: string;
          assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
        };
        const tag = typeof data.tag_name === 'string' ? data.tag_name : null;
        const version =
          (typeof data.name === 'string'
            ? /\((\d+\.\d+\.\d+)\)/.exec(data.name)?.[1]
            : undefined) ??
          tag?.replace(/^desktop-v/, '').replace(/^v/, '') ??
          null;
        const assets: DesktopReleaseAsset[] = Array.isArray(data.assets)
          ? data.assets
              .filter(
                (a): a is { name: string; browser_download_url: string; size?: number } =>
                  typeof a?.name === 'string' && typeof a?.browser_download_url === 'string',
              )
              .map((a) => ({
                name: a.name,
                url: a.browser_download_url,
                ...(typeof a.size === 'number' ? { size: a.size } : {}),
              }))
          : [];
        const info: DesktopReleaseInfo = {
          available: tag !== null && assets.length > 0,
          tag,
          version,
          publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
          releaseUrl: typeof data.html_url === 'string' ? data.html_url : FALLBACK_RELEASE_URL,
          assets,
        };
        return cacheResult(info, successTtlMs);
      } catch {
        return cacheResult(unavailableRelease(), errorTtlMs);
      }
    })().finally(() => {
      if (inFlight.get(key)?.promise === promise) {
        inFlight.delete(key);
      }
    });

    inFlight.set(key, { fetchFn: activeFetch, promise });
    return cloneRelease(await promise);
  };
}
