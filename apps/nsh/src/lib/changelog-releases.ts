export const RELEASE_PREVIEW_URL = "https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview";
export const RELEASE_CANARY_URL = "https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary";
export const RELEASE_STABLE_URL = "https://github.com/cairn-workspace/cairn/releases";
export const RELEASES_API_URL = "https://api.github.com/repos/cairn-workspace/cairn/releases?per_page=20";

export type ReleaseChannelId = "preview" | "canary" | "stable";

export interface ChannelReleaseEntry {
  tag: string;
  version: string;
  name: string;
  channel: ReleaseChannelId;
  publishedAt: string | null;
  notes: string | null;
  url: string;
}

export type ChannelReleasesMap = Record<ReleaseChannelId, ChannelReleaseEntry[]>;

export function releasePageUrlForChannel(channel: ReleaseChannelId): string {
  if (channel === "canary") return RELEASE_CANARY_URL;
  if (channel === "preview") return RELEASE_PREVIEW_URL;
  return RELEASE_STABLE_URL;
}

const VERSION_IN_TEXT_RE = /\b(\d+\.\d+\.\d+(?:[-+.\w]*)?)\b/;

function classifyReleaseChannel(tag: string, prerelease: boolean): ReleaseChannelId | null {
  const lower = tag.toLowerCase();
  if (lower === "nsh-preview") return "preview";
  if (lower === "nsh-canary") return "canary";
  if (lower === "nsh-stable") return "stable";
  if (!prerelease && /^v?\d+\.\d+\.\d+/.test(tag)) return "stable";
  return null;
}

function extractReleaseVersion(tag: string, name: string, body: string | null): string {
  const fromName = VERSION_IN_TEXT_RE.exec(name)?.[1];
  if (fromName) return fromName;
  const fromTag = VERSION_IN_TEXT_RE.exec(tag)?.[1];
  if (fromTag) return fromTag;
  const fromBody = body
    ? /^#\s+Cairn\s+(?:Canary|Preview|Stable)\s+(\d+\.\d+\.\d+(?:[-+.\w]*)?)/im.exec(body)?.[1]
    : undefined;
  return fromBody ?? tag.replace(/^v/, "");
}

function makeFallbackRelease(
  channel: ReleaseChannelId,
  version: string,
  notes: string | null,
): ChannelReleaseEntry {
  const label = channel === "canary" ? "Canary" : channel === "preview" ? "Preview" : "Stable";
  return {
    tag: `nsh-${channel}`,
    version,
    name: `Cairn ${label} ${version}`,
    channel,
    publishedAt: null,
    notes,
    url: releasePageUrlForChannel(channel),
  };
}

export async function fetchAllChannelReleases(
  fetcher: typeof fetch = fetch,
  fallback?: {
    channel: ReleaseChannelId;
    version?: string | null;
    notes?: string | null;
    manifestUrls?: readonly string[];
  },
): Promise<{ releases: ChannelReleasesMap; usedFallback: boolean }> {
  const releases: ChannelReleasesMap = { preview: [], canary: [], stable: [] };
  let apiOk = false;
  try {
    const res = await fetcher(RELEASES_API_URL);
    if (res.ok) {
      const list = (await res.json()) as Array<{
        tag_name?: unknown;
        name?: unknown;
        prerelease?: unknown;
        draft?: unknown;
        published_at?: unknown;
        body?: unknown;
        html_url?: unknown;
      }>;
      if (Array.isArray(list)) {
        apiOk = true;
        for (const item of list) {
          if (item.draft === true || typeof item.tag_name !== "string") continue;
          const channel = classifyReleaseChannel(item.tag_name, item.prerelease === true);
          if (!channel) continue;
          const notes = typeof item.body === "string" ? item.body : null;
          const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.tag_name;
          releases[channel].push({
            tag: item.tag_name,
            version: extractReleaseVersion(item.tag_name, name, notes),
            name,
            channel,
            publishedAt: typeof item.published_at === "string" ? item.published_at : null,
            notes,
            url: typeof item.html_url === "string" && item.html_url ? item.html_url : releasePageUrlForChannel(channel),
          });
        }
      }
    }
  } catch {
  }
  if (!apiOk && fallback) {
    if (fallback.version) {
      releases[fallback.channel].push(makeFallbackRelease(fallback.channel, fallback.version, fallback.notes ?? null));
      return { releases, usedFallback: true };
    }
    for (const url of fallback.manifestUrls ?? []) {
      try {
        const manifestRes = await fetcher(url);
        if (!manifestRes.ok) continue;
        const data = (await manifestRes.json()) as { version?: unknown; notes?: unknown };
        if (typeof data.version === "string" && data.version) {
          releases[fallback.channel].push(
            makeFallbackRelease(fallback.channel, data.version, typeof data.notes === "string" ? data.notes : null),
          );
          return { releases, usedFallback: true };
        }
      } catch {
      }
    }
  }
  return { releases, usedFallback: !apiOk };
}
