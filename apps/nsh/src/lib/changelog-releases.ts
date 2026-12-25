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
  notesZh?: string | null;
  url: string;
}

export function nonEmptyNotes(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function resolveLocalizedReleaseNotes(
  notes: string | null | undefined,
  notesZh: string | null | undefined,
  locale?: string | null,
): string | null {
  const normalized = (locale ?? "").trim().toLowerCase();
  if (normalized.startsWith("zh")) {
    const zh = nonEmptyNotes(notesZh);
    if (zh) return zh;
  }
  return nonEmptyNotes(notes);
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
  notesZh?: string | null,
): ChannelReleaseEntry {
  const label = channel === "canary" ? "Canary" : channel === "preview" ? "Preview" : "Stable";
  return {
    tag: `nsh-${channel}`,
    version,
    name: `Cairn ${label} ${version}`,
    channel,
    publishedAt: null,
    notes,
    notesZh: nonEmptyNotes(notesZh),
    url: releasePageUrlForChannel(channel),
  };
}

function manifestChannelFromUrl(url: string): ReleaseChannelId | null {
  const lower = url.toLowerCase();
  if (lower.includes("/nsh-canary/")) return "canary";
  if (lower.includes("/nsh-preview/")) return "preview";
  if (lower.includes("/nsh-stable/")) return "stable";
  return null;
}

async function hydrateManifestNotesZh(
  fetcher: typeof fetch,
  releases: ChannelReleasesMap,
  fallback: {
    channel: ReleaseChannelId;
    version?: string | null;
    notesZh?: string | null;
    manifestUrls?: readonly string[];
  },
): Promise<void> {
  const localZh = nonEmptyNotes(fallback.notesZh);
  if (fallback.version && localZh) {
    for (const entry of releases[fallback.channel]) {
      if (entry.version === fallback.version && !nonEmptyNotes(entry.notesZh)) {
        entry.notesZh = localZh;
      }
    }
  }
  const urls = fallback.manifestUrls ?? [];
  if (urls.length === 0) return;
  const targets = releases[fallback.channel].filter((entry) => !nonEmptyNotes(entry.notesZh));
  if (targets.length === 0) return;

  for (const url of urls) {
    const urlChannel = manifestChannelFromUrl(url) ?? fallback.channel;
    if (urlChannel !== fallback.channel) continue;
    try {
      const res = await fetcher(url);
      if (!res.ok) continue;
      const data = (await res.json()) as { version?: unknown; notesZh?: unknown };
      const zh = nonEmptyNotes(data.notesZh);
      if (!zh || typeof data.version !== "string") continue;
      for (const entry of targets) {
        if (entry.version === data.version && !nonEmptyNotes(entry.notesZh)) {
          entry.notesZh = zh;
        }
      }
      if (targets.every((entry) => Boolean(nonEmptyNotes(entry.notesZh)))) return;
    } catch {
    }
  }
}

export async function fetchAllChannelReleases(
  fetcher: typeof fetch = fetch,
  fallback?: {
    channel: ReleaseChannelId;
    version?: string | null;
    notes?: string | null;
    notesZh?: string | null;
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
            notesZh: null,
            url: typeof item.html_url === "string" && item.html_url ? item.html_url : releasePageUrlForChannel(channel),
          });
        }
      }
    }
  } catch {
  }
  if (apiOk && fallback) {
    await hydrateManifestNotesZh(fetcher, releases, fallback);
    return { releases, usedFallback: false };
  }
  if (!apiOk && fallback) {
    if (fallback.version) {
      releases[fallback.channel].push(
        makeFallbackRelease(fallback.channel, fallback.version, fallback.notes ?? null, fallback.notesZh ?? null),
      );
      return { releases, usedFallback: true };
    }
    for (const url of fallback.manifestUrls ?? []) {
      try {
        const manifestRes = await fetcher(url);
        if (!manifestRes.ok) continue;
        const data = (await manifestRes.json()) as { version?: unknown; notes?: unknown; notesZh?: unknown };
        if (typeof data.version === "string" && data.version) {
          releases[fallback.channel].push(
            makeFallbackRelease(
              fallback.channel,
              data.version,
              typeof data.notes === "string" ? data.notes : null,
              nonEmptyNotes(data.notesZh),
            ),
          );
          return { releases, usedFallback: true };
        }
      } catch {
      }
    }
  }
  return { releases, usedFallback: !apiOk };
}
