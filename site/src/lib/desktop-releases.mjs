import siteConfig from '../../../packages/shared/src/data/site-config.json' with { type: 'json' };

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
    descEn: 'For everyday use. Checks for updates daily.',
    descZh: '适合日常使用，每天自动检查更新。',
    commands: {
      mac: 'curl -fsSL https://cairne.org/install.sh | sh',
    },
  },
  canary: {
    id: 'canary',
    tag: CANARY_TAG,
    apiUrl: `https://api.github.com/repos/${REPO}/releases/tags/${CANARY_TAG}`,
    releasePageUrl: `https://github.com/${REPO}/releases/tag/${CANARY_TAG}`,
    labelEn: 'Canary',
    labelZh: 'Canary',
    descEn: 'Get new features and fixes early. You may run into bugs.',
    descZh: '抢先体验新功能，更早用上修复。偶尔可能遇到问题。',
    commands: {
      mac: 'curl -fsSL https://cairne.org/install.sh | sh -s -- --channel canary',
    },
  },
};

export function normalizeChannel(raw) {
  return raw === 'canary' ? 'canary' : 'stable';
}

const PACKAGE_MATCHERS = [
  {
    system: 'mac-arm64',
    channels: CHANNELS,
    label: 'macOS · Apple silicon',
    patterns: [/^Cairn-(\d+)\.(\d+)\.(\d+)-darwin-arm64\.dmg$/],
  },
  {
    system: 'mac-x64',
    channels: ['stable'],
    label: 'macOS · Intel',
    patterns: [/^Cairn-(\d+)\.(\d+)\.(\d+)-darwin-x64\.dmg$/],
  },
  {
    system: 'win-x64',
    channels: CHANNELS,
    label: 'Windows · x64',
    patterns: [/^Cairn-(\d+)\.(\d+)\.(\d+)-windows-x86_64-setup\.exe$/],
  },
];

export function isOffered(system, channel) {
  return PACKAGE_MATCHERS.some((spec) => spec.system === system && spec.channels.includes(channel));
}

export function fallbackPackagesForChannel(channel = 'stable') {
  const id = normalizeChannel(channel);
  const meta = CHANNEL_META[id];
  return PACKAGE_MATCHERS.filter((spec) => isOffered(spec.system, id)).map((spec) => ({
    system: spec.system,
    label: spec.label,
    file: null,
    version: id,
    sizeMb: null,
    url: meta.releasePageUrl,
  }));
}

export const FALLBACK_PACKAGES = fallbackPackagesForChannel('stable');

const APPLE_ICON =
  '<svg class="i apple" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path fill="currentColor" stroke="none" d="M16.96 1.1c.18 2.46-1.93 5-4.43 4.93C12.25 3.8 14.5 1.2 16.96 1.1ZM20.92 8.1c-4.07 2.64-3.48 7.45.53 9.06-1.19 2.85-3 5.76-5.15 5.76-1.45 0-2.2-.9-4.09-.9-1.72 0-2.68.9-4.03.9-2.44 0-5.83-5.54-5.83-10.1 0-4.14 2.76-6.79 5.96-6.79 1.72 0 2.78.97 4 .97 1.09 0 2.61-1.08 4.34-1.08 1.77 0 3.28.8 4.27 2.18Z"/></svg>';
const WINDOWS_ICON =
  '<svg class="i windows" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path fill="currentColor" stroke="none" d="M2 2H11V11H2ZM13 2H22V11H13ZM2 13H11V22H2ZM13 13H22V22H13Z"/></svg>';
const DOWNLOAD_ICON =
  '<svg class="i download" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-download"/></svg>';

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

function candidates(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return PACKAGE_MATCHERS.map((spec) => {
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
    return { spec, best };
  });
}

function packageInfo(spec, best, fallback) {
  if (!best) return { ...fallback };
  return {
    system: spec.system,
    label: spec.label,
    file: best.asset.name,
    version: `v${best.semver.join('.')}`,
    sizeMb: toSizeMb(best.asset.size),
    url: toSafeUrl(best.asset.browser_download_url, fallback.url),
  };
}

export function selectPreviewPackages(assets) {
  return candidates(assets).map(({ spec, best }, i) =>
    packageInfo(spec, best, FALLBACK_PACKAGES[i]),
  );
}

export function selectChannelRelease(assets, channel = 'stable', notes = '') {
  const id = normalizeChannel(channel);
  const meta = CHANNEL_META[id];
  const header =
    typeof notes === 'string' && /^# Cairn (Stable|Canary) (\d+\.\d+\.\d+)\s*\n\s*\S/.exec(notes);
  const builds = candidates(assets);
  const macs = builds.filter(
    ({ spec, best }) => best && spec.system.startsWith('mac-') && isOffered(spec.system, id),
  );
  const newestMac = macs.sort((a, b) => compareSemver(b.best.semver, a.best.semver))[0]?.best;
  const packages = builds.map(({ spec, best }) => {
    // Keep Mac architectures on one version. Windows publishes independently.
    const current = spec.system.startsWith('mac-') ? newestMac : best;
    const available = !!(
      isOffered(spec.system, id) &&
      best &&
      current &&
      compareSemver(best.semver, current.semver) === 0
    );
    const fallback = {
      system: spec.system,
      label: spec.label,
      file: null,
      sizeMb: null,
      version: current ? `v${current.semver.join('.')}` : id,
      url: meta.releasePageUrl,
    };
    const pkg = packageInfo(spec, available ? best : null, fallback);
    if (available && best.updatedAtMs)
      pkg.updated = new Date(best.updatedAtMs).toISOString().slice(0, 10);
    if (available && header && header[1] === meta.labelEn && pkg.version === 'v' + header[2])
      pkg.notesUrl = meta.releasePageUrl;
    return { ...pkg, channel: id, available };
  });
  const version = packages.find((pkg) => pkg.available)?.version ?? null;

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
      return selectChannelRelease(data?.assets, id, data?.body);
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

export function deviceSketch(system) {
  return `<svg class="device" aria-hidden="true" viewBox="0 0 200 130"><use href="#device-${escapeAttr(system)}"/></svg>`;
}

function renderPackage(pkg, suggested) {
  const fileAttrs =
    pkg.file === null
      ? ''
      : ` data-file="${escapeAttr(pkg.file)}" download="${escapeAttr(pkg.file)}"`;
  const channelAttr = pkg.channel ? ` data-channel="${escapeAttr(pkg.channel)}"` : '';
  const url = escapeAttr(pkg.url);
  const system = escapeAttr(pkg.system);
  const label =
    pkg.system === 'mac-arm64'
      ? 'Mac · <span lang="en">Apple silicon</span><span lang="zh-CN">Apple 芯片</span>'
      : escapeAttr(pkg.label);
  const date = pkg.updated
    ? ` · <time datetime="${escapeAttr(pkg.updated)}">${escapeAttr(pkg.updated)}</time>`
    : '';
  const meta =
    escapeAttr(pkg.sizeMb === null ? pkg.version : `${pkg.version} · ${pkg.sizeMb} MB`) + date;
  if (system === 'mac-x64') {
    return `<a class="intel-link${suggested ? ' suggested' : ''}" data-system="${system}"${channelAttr} ${fileAttrs} href="${url}" target="_blank" rel="noopener">${deviceSketch(pkg.system)}<span lang="en">Download for Intel Mac</span><span lang="zh-CN">下载 Intel Mac 版</span>${DOWNLOAD_ICON}</a>`;
  }
  const icon = system === 'win-x64' ? WINDOWS_ICON : APPLE_ICON;
  return `<a class="package${suggested ? ' suggested' : ''}" data-system="${system}"${channelAttr} ${fileAttrs} href="${url}" target="_blank" rel="noopener">${deviceSketch(pkg.system)}${icon}<span class="pkg-info"><strong>${label}</strong><span class="badge-rec"><span lang="en">Recommended</span><span lang="zh-CN">推荐</span></span></span><small>${meta}</small>${DOWNLOAD_ICON}</a>`;
}

export function windowsFeedbackUrl(channel, version) {
  const url = new URL(`${siteConfig.githubRepoUrl}/issues/new`);
  const build = version?.startsWith('v') ? ' ' + version : '';
  url.searchParams.set('template', 'bug_report.md');
  url.searchParams.set('title', `[Windows x64 · ${CHANNEL_META[channel].labelEn}${build}] `);
  return url.href;
}

export function renderPackageRows(packages, channel, detected = '') {
  const rows = [];
  const meta = CHANNEL_META[channel];
  const windows = packages.find((p) => p.system === 'win-x64' && p.available !== false);
  const windowsFirst = detected.startsWith('win-');
  const order = windowsFirst
    ? ['win-x64', 'mac-arm64', 'mac-x64']
    : ['mac-arm64', 'win-x64', 'mac-x64'];
  for (const system of order) {
    if (!isOffered(system, channel)) continue;
    const pkg = packages.find((entry) => entry.system === system && entry.available !== false);
    if (pkg) {
      const recommended = system === detected && channel === (windowsFirst ? 'canary' : 'stable');
      rows.push(renderPackage(pkg, recommended));
    } else if (system === 'win-x64') {
      rows.push(
        `<div class="package-note unavailable">${deviceSketch(system)}<span><strong>Windows x64</strong><span lang="en">Installer currently unavailable.</span><span lang="zh-CN">安装包暂不可用。</span></span><a href="${meta.releasePageUrl}" target="_blank" rel="noopener"><span lang="en">View ${meta.labelEn} release</span><span lang="zh-CN">查看 ${meta.labelZh} 发布页</span> ↗</a></div>`,
      );
    }
  }
  if (channel === 'canary') {
    rows.push(
      `<button type="button" class="intel-link" data-switch-channel="stable">${deviceSketch('mac-x64')}<span lang="en">Intel Mac · Switch to Stable</span><span lang="zh-CN">Intel Mac · 切换到 Stable</span></button>`,
    );
  }
  if (windows) {
    const recommend =
      channel === 'stable'
        ? '<button type="button" data-switch-channel="canary"><span lang="en">Try Windows Canary</span><span lang="zh-CN">Windows 推荐用 Canary</span> →</button>'
        : '';
    rows.push(
      `<div class="win-actions">${recommend}<a class="win-feedback" href="${escapeAttr(windowsFeedbackUrl(channel, windows.version))}" target="_blank" rel="noopener"><span lang="en">Report a Windows issue</span><span lang="zh-CN">反馈 Windows 版问题</span> ↗</a></div>`,
    );
  }
  const notes =
    packages.find((pkg) => pkg.notesUrl && pkg.system === detected) ??
    (!detected ? packages.find((pkg) => pkg.notesUrl) : null);
  if (notes)
    rows.push(
      `<a class="build-notes" href="${escapeAttr(notes.notesUrl)}" target="_blank" rel="noopener">${escapeAttr(notes.version)} · <span lang="zh-CN">本次更新</span><span lang="en">Release notes</span> ↗</a>`,
    );
  return rows.join('\n');
}

export function renderPackagesHtml(packages) {
  return `<div id="packages">${renderPackageRows(packages, 'stable')}</div>`;
}
