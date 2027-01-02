import {
  CHANNEL_META,
  deviceSketch,
  isOffered,
  renderPackageRows,
  fallbackChannelRelease,
  normalizeChannel,
  selectChannelRelease,
} from '../lib/desktop-releases.mjs';

export function packageFocus(platform, arch, chosen) {
  if (chosen) return chosen.system;
  return platform === 'mac' && !arch ? 'mac' : '';
}

export function formatTerminalCommands(channel = 'stable') {
  const id = normalizeChannel(channel);
  return { ...CHANNEL_META[id].commands };
}

export function createDownloadController({
  platform = '',
  initialChannel,
  initialReleases = {},
  fetchImpl = globalThis.fetch,
  onChange = () => {},
} = {}) {
  const releases = {
    stable: initialReleases.stable ?? fallbackChannelRelease('stable'),
    canary: fallbackChannelRelease('canary'),
  };
  const fetched = {
    stable: false,
    canary: false,
  };
  let channel = ['stable', 'canary'].includes(initialChannel) ? initialChannel : platform === 'win' ? 'canary' : 'stable';
  let status = releases[channel].available ? 'ready' : 'idle';
  let error = null;
  let seq = 0;
  let activeAbort = null;

  const snapshot = () => ({
    channel,
    meta: CHANNEL_META[channel],
    release: releases[channel],
    status,
    error,
    commands: formatTerminalCommands(channel),
  });

  const emit = () => {
    onChange(snapshot());
  };

  async function selectChannel(nextChannel, { forceRefresh = false } = {}) {
    const target = normalizeChannel(nextChannel);
    const shouldFetch = forceRefresh || !fetched[target];
    if (target === channel && status === 'loading' && !forceRefresh) return snapshot();
    const mySeq = ++seq;
    channel = target;
    error = null;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }

    if (!shouldFetch) {
      status = releases[target].available ? 'ready' : 'error';
      emit();
      return snapshot();
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;
    if (target === 'canary') {
      releases.canary = fallbackChannelRelease('canary');
      fetched.canary = false;
    }
    status = 'loading';
    emit();

    try {
      const res = await fetchImpl(CHANNEL_META[target].apiUrl, {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
        signal: controller?.signal,
      });
      if (mySeq !== seq) return snapshot();
      if (!res || !res.ok) {
        status = 'error';
        error = `HTTP ${res?.status ?? 'error'}`;
        emit();
        return snapshot();
      }
      const data = await res.json();
      if (mySeq !== seq) return snapshot();
      const parsed = selectChannelRelease(data?.assets, target, data?.body);
      releases[target] = parsed;
      fetched[target] = true;
      status = parsed.available ? 'ready' : 'error';
      if (!parsed.available) error = 'no-packages';
      emit();
      return snapshot();
    } catch (err) {
      if (mySeq !== seq) return snapshot();
      status = 'error';
      error = err?.message || 'network-error';
      emit();
      return snapshot();
    } finally {
      if (activeAbort === controller) activeAbort = null;
    }
  }

  function retry() {
    return selectChannel(channel, { forceRefresh: true });
  }

  function getPackage(targetChannel, system) {
    const id = normalizeChannel(targetChannel);
    return (
      releases[id].packages.find(
        (pkg) => isOffered(pkg.system, id) && pkg.system === system && pkg.available,
      ) ?? null
    );
  }

  return {
    getState: snapshot,
    selectChannel,
    retry,
    getPackage,
    selectedPackage: (system) => getPackage(channel, system),
  };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildPackagesMarkup({ release, channel, meta, platform, detectedArch, L }) {
  const packages = release.packages.filter((pkg) => isOffered(pkg.system, channel));
  const available = packages.filter((pkg) => pkg.available);
  const detectedSys = platform ? `${platform}-${detectedArch}` : '';
  if (available.length === 0) {
    return `<div class="package-note"><span><strong>${escapeHtml(L(`${meta.labelEn} packages unavailable`, `${meta.labelZh} 安装包暂不可用`))}</strong> — ${escapeHtml(L('Check the release page for this channel.', '请前往该通道的发布页查看。'))}</span><a href="${escapeHtml(release.releasePageUrl)}" target="_blank" rel="noopener">${escapeHtml(L('View release', '查看发布页'))}</a></div>`;
  }
  return renderPackageRows(packages, channel, detectedSys);
}

export function renderStatusHtml({ status, meta, release, platform, L }) {
  const channel = L(meta.labelEn, meta.labelZh);
  if (status === 'loading') {
    if (release.available) return '';
    return `<span>${escapeHtml(L(`Checking latest ${channel} builds…`, `正在获取 ${channel} 安装包…`))}</span>`;
  }
  if (status !== 'error') return '';
  const retry = `<button type="button" id="channel-retry">${escapeHtml(L('Retry', '重试'))}</button>`;
  const link = `<a href="${escapeHtml(release.releasePageUrl)}" target="_blank" rel="noopener">${escapeHtml(L(`View ${channel} on GitHub`, `前往 GitHub 查看 ${channel}`))} ↗</a>`;
  if (release.available) {
    return `<span>${escapeHtml(L(`Could not refresh ${channel} builds.`, `暂时无法刷新 ${channel} 版本列表。`))}</span> ${retry} · ${link}`;
  }
  const title = L(`Couldn’t load ${channel} downloads`, `暂时无法获取 ${channel} 安装包`);
  const hint = L('Check the release page for your installer or try again here.', '你可以到发布页查找安装包，或在这里重试。');
  const device = deviceSketch(platform === 'win' ? 'win-x64' : 'mac-arm64');
  const alternate = meta === CHANNEL_META.canary
    ? `<button type="button" data-switch-channel="stable">${L('Show Stable downloads','查看 Stable 下载')}</button>`
    : '';
  return `<div class="release-help">${device}<div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(hint)}</p><div>${alternate}${retry}${link}</div></div></div>`;
}

export const INSTALL_INSTRUCTIONS = {
  win: [
    ['Open the downloaded .exe file.', '打开下载的 .exe 安装程序。'],
    ['Choose a folder and finish setup.', '选择安装位置，按提示完成安装。'],
    ['Open Cairn and connect your account.', '打开 Cairn，连接你的账号。'],
  ],
  mac: [
    ['Open the downloaded DMG.', '打开下载的 DMG 文件。'],
    ['Drag Cairn to Applications.', '将 Cairn 拖进「应用程序」。'],
    ['Open Cairn and connect a subscription.', '启动 Cairn，连接你的订阅。'],
  ],
};
