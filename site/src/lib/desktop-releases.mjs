import siteConfig from '../../../packages/shared/src/ui-tokens/site-config.json' with { type: 'json' };

const REPO = siteConfig.githubRepoSlug;
const STABLE_TAG = siteConfig.desktopReleaseTag;
const CANARY_TAG = 'nsh-canary';

export const CHANNELS = ['stable', 'canary'];

export const CHANNEL_META = {
  stable: {
    id: 'stable',
    tag: STABLE_TAG,
    apiUrl: `https://api.github.com/repos/${REPO}/releases/tags/${STABLE_TAG}`,
    releasePageUrl: `https://github.com/${REPO}/releases/tag/${STABLE_TAG}`,
    labelEn: 'Stable',
    labelZh: 'Stable',
    descEn: 'Checked daily for everyday use.',
    descZh: '每日检查，适合日常使用。',
    commands: {
      mac: 'curl -fsSL https://cairne.org/install.sh | sh',
      win: 'irm https://cairne.org/install.ps1 | iex',
    },
  },
  canary: {
    id: 'canary',
    tag: CANARY_TAG,
    apiUrl: `https://api.github.com/repos/${REPO}/releases/tags/${CANARY_TAG}`,
    releasePageUrl: `https://github.com/${REPO}/releases/tag/${CANARY_TAG}`,
    labelEn: 'Canary',
    labelZh: 'Canary',
    descEn: 'Follows relevant changes on main; may be less reliable.',
    descZh: '紧跟 main 上的相关改动，稳定性可能较低。',
    commands: {
      mac: 'curl -fsSL https://cairne.org/install.sh | sh -s -- --channel canary',
      win: "$env:CAIRN_CHANNEL='canary'; irm https://cairne.org/install.ps1 | iex",
    },
  },
};

export function normalizeChannel(raw) {
  return raw === 'canary' ? 'canary' : 'stable';
}

const PACKAGE_MATCHERS = [
  {
    system: 'mac-arm64',
    label: 'macOS · Apple silicon',
    patterns: [/^Cairn-(\d+)\.(\d+)\.(\d+)-darwin-arm64\.dmg$/],
  },
  {
    system: 'mac-x64',
    label: 'macOS · Intel',
    patterns: [/^Cairn-(\d+)\.(\d+)\.(\d+)-darwin-x64\.dmg$/],
  },
  {
    system: 'win-x64',
    label: 'Windows · x64',
    patterns: [
      /^Cairn-(\d+)\.(\d+)\.(\d+)-windows-x86_64-setup\.exe$/,
      /^Cairn-(\d+)\.(\d+)\.(\d+)-windows-x86_64\.zip$/,
    ],
  },
];

export function fallbackPackagesForChannel(channel = 'stable') {
  const id = normalizeChannel(channel);
  const meta = CHANNEL_META[id];
  return PACKAGE_MATCHERS.map((spec) => ({
    system: spec.system,
    label: spec.label,
    file: null,
    version: id,
    sizeMb: null,
    url: meta.releasePageUrl,
  }));
}

export const FALLBACK_PACKAGES = fallbackPackagesForChannel('stable');

export const APPLE_ICON =
  '<svg class="i apple" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path fill="currentColor" stroke="none" d="M16.96 1.1c.18 2.46-1.93 5-4.43 4.93C12.25 3.8 14.5 1.2 16.96 1.1ZM20.92 8.1c-4.07 2.64-3.48 7.45.53 9.06-1.19 2.85-3 5.76-5.15 5.76-1.45 0-2.2-.9-4.09-.9-1.72 0-2.68.9-4.03.9-2.44 0-5.83-5.54-5.83-10.1 0-4.14 2.76-6.79 5.96-6.79 1.72 0 2.78.97 4 .97 1.09 0 2.61-1.08 4.34-1.08 1.77 0 3.28.8 4.27 2.18Z"/></svg>';
export const WINDOWS_ICON =
  '<svg class="i windows" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path fill="currentColor" stroke="none" d="M2 2H11V11H2ZM13 2H22V11H13ZM2 13H11V22H2ZM13 13H22V22H13Z"/></svg>';
export const DOWNLOAD_ICON =
  '<svg class="i download" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v13m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>';

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function compareCandidate(a, b) {
  const diff = compareSemver(a.semver, b.semver);
  if (diff !== 0) return diff;
  return (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0);
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function toSizeMb(size) {
  const sizeBytes = Number(size);
  return Number.isFinite(sizeBytes) && sizeBytes > 0
    ? Math.max(1, Math.round(sizeBytes / (1024 * 1024)))
    : null;
}

function toSafeUrl(raw, fallbackUrl) {
  return typeof raw === 'string' && raw.startsWith('https://') ? raw : fallbackUrl;
}

export function selectPreviewPackages(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return PACKAGE_MATCHERS.map((spec) => {
    const fallback = FALLBACK_PACKAGES.find((item) => item.system === spec.system);
    let best = null;
    for (const pattern of spec.patterns) {
      for (const asset of list) {
        if (!asset || typeof asset.name !== 'string') continue;
        const match = pattern.exec(asset.name);
        if (!match) continue;
        const semver = [Number(match[1]), Number(match[2]), Number(match[3])];
        const updatedAtMs = asset.updated_at ? Date.parse(asset.updated_at) || 0 : 0;
        const candidate = { asset, semver, updatedAtMs };
        if (!best || compareCandidate(candidate, best) > 0) best = candidate;
      }
      if (best) break;
    }
    if (!best) return { ...fallback };
    return {
      system: spec.system,
      label: spec.label,
      file: best.asset.name,
      version: `v${best.semver.join('.')}`,
      sizeMb: toSizeMb(best.asset.size),
      url: toSafeUrl(best.asset.browser_download_url, fallback.url),
    };
  });
}

export function selectChannelRelease(assets, channel = 'stable') {
  const id = normalizeChannel(channel);
  const meta = CHANNEL_META[id];
  const list = Array.isArray(assets) ? assets : [];
  let targetSemver = null;
  for (const spec of PACKAGE_MATCHERS) {
    for (const pattern of spec.patterns) {
      for (const asset of list) {
        if (!asset || typeof asset.name !== 'string') continue;
        const match = pattern.exec(asset.name);
        if (!match) continue;
        const semver = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (!targetSemver || compareSemver(semver, targetSemver) > 0) {
          targetSemver = semver;
        }
      }
    }
  }

  const version = targetSemver ? `v${targetSemver.join('.')}` : null;
  const packages = PACKAGE_MATCHERS.map((spec) => {
    let best = null;
    if (targetSemver) {
      for (const pattern of spec.patterns) {
        for (const asset of list) {
          if (!asset || typeof asset.name !== 'string') continue;
          const match = pattern.exec(asset.name);
          if (!match) continue;
          const semver = [Number(match[1]), Number(match[2]), Number(match[3])];
          if (compareSemver(semver, targetSemver) !== 0) continue;
          const updatedAtMs = asset.updated_at ? Date.parse(asset.updated_at) || 0 : 0;
          const candidate = { asset, semver, updatedAtMs };
          if (!best || compareCandidate(candidate, best) > 0) best = candidate;
        }
        if (best) break;
      }
    }
    if (!best) {
      return {
        system: spec.system,
        label: spec.label,
        channel: id,
        file: null,
        version: version ?? id,
        sizeMb: null,
        url: meta.releasePageUrl,
        available: false,
      };
    }
    return {
      system: spec.system,
      label: spec.label,
      channel: id,
      file: best.asset.name,
      version,
      sizeMb: toSizeMb(best.asset.size),
      url: toSafeUrl(best.asset.browser_download_url, meta.releasePageUrl),
      available: true,
    };
  });

  return {
    channel: id,
    tag: meta.tag,
    releasePageUrl: meta.releasePageUrl,
    version,
    available: packages.some((pkg) => pkg.available),
    packages,
  };
}

export function fallbackChannelRelease(channel = 'stable') {
  return selectChannelRelease([], channel);
}

const cachedChannelPromises = new Map();

export async function fetchChannelRelease(
  channel = 'stable',
  {
    fetchImpl = fetch,
    token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
    timeoutMs = 5000,
    useCache = true,
  } = {},
) {
  const id = normalizeChannel(channel);
  const meta = CHANNEL_META[id];
  if (typeof process !== 'undefined' && process.env?.CAIRN_SITE_OFFLINE === '1') {
    return fallbackChannelRelease(id);
  }
  const cacheable = useCache && fetchImpl === fetch;
  if (cacheable && cachedChannelPromises.has(id)) return cachedChannelPromises.get(id);

  const load = (async () => {
    try {
      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'cairn-site-build',
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(meta.apiUrl, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return fallbackChannelRelease(id);
      const data = await res.json();
      return selectChannelRelease(data?.assets, id);
    } catch {
      return fallbackChannelRelease(id);
    }
  })();

  if (cacheable) cachedChannelPromises.set(id, load);
  return load;
}

export async function fetchChannelReleases(options = {}) {
  const [stable, canary] = await Promise.all([
    fetchChannelRelease('stable', options),
    fetchChannelRelease('canary', options),
  ]);
  return { stable, canary };
}

let cachedPackagesPromise = null;

export async function fetchDesktopPackages({
  fetchImpl = fetch,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  timeoutMs = 5000,
  useCache = true,
} = {}) {
  if (process.env.CAIRN_SITE_OFFLINE === '1') {
    return FALLBACK_PACKAGES.map((item) => ({ ...item }));
  }
  const cacheable = useCache && fetchImpl === fetch;
  if (cacheable && cachedPackagesPromise) return cachedPackagesPromise;

  const load = (async () => {
    try {
      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'cairn-site-build',
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(CHANNEL_META.stable.apiUrl, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return FALLBACK_PACKAGES.map((item) => ({ ...item }));
      const data = await res.json();
      return selectPreviewPackages(data?.assets);
    } catch {
      return FALLBACK_PACKAGES.map((item) => ({ ...item }));
    }
  })();

  if (cacheable) cachedPackagesPromise = load;
  return load;
}

export function renderPackagesHtml(packages) {
  const items = packages
    .map((pkg) => {
      const icon = pkg.system.startsWith('win') ? WINDOWS_ICON : APPLE_ICON;
      const fileAttrs =
        pkg.file === null
          ? ''
          : ` data-file="${escapeAttr(pkg.file)}" download="${escapeAttr(pkg.file)}"`;
      const channelAttr = pkg.channel ? ` data-channel="${escapeAttr(pkg.channel)}"` : '';
      const url = escapeAttr(pkg.url);
      const system = escapeAttr(pkg.system);
      const label = escapeAttr(pkg.label);
      const meta = escapeAttr(
        pkg.sizeMb === null ? pkg.version : `${pkg.version} · ${pkg.sizeMb} MB`,
      );
      return `<a class="package" data-system="${system}"${channelAttr} ${fileAttrs} href="${url}" target="_blank" rel="noopener">${icon}<span class="pkg-info"><strong>${label}</strong><span class="badge-rec"><span lang="en">Recommended</span><span lang="zh-CN">推荐</span></span></span><small>${meta}</small>${DOWNLOAD_ICON}</a>`;
    })
    .join('\n');
  return `<div id="packages">${items}</div>`;
}
