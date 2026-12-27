import {
  CHANNEL_META,
  fallbackChannelRelease,
  normalizeChannel,
  selectChannelRelease,
} from '../lib/desktop-releases.mjs';

export function formatTerminalCommands(channel = 'stable') {
  const id = normalizeChannel(channel);
  return { ...CHANNEL_META[id].commands };
}

export function createDownloadController({
  initialReleases = {},
  fetchImpl = globalThis.fetch,
  onChange = () => {},
} = {}) {
  const releases = {
    stable: initialReleases.stable ?? fallbackChannelRelease('stable'),
    canary: initialReleases.canary ?? fallbackChannelRelease('canary'),
  };
  const fetched = {
    stable: false,
    canary: false,
  };
  let channel = 'stable';
  let status = releases.stable.available ? 'ready' : 'idle';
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

    const mySeq = ++seq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;
    status = 'loading';
    emit();

    try {
      const res = await fetchImpl(CHANNEL_META[target].apiUrl, {
        headers: { Accept: 'application/vnd.github+json' },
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
      const parsed = selectChannelRelease(data?.assets, target);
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
    return releases[id].packages.find((pkg) => pkg.system === system && pkg.available) ?? null;
  }

  return {
    getState: snapshot,
    selectChannel,
    retry,
    getPackage,
  };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildPackagesMarkup({ release, channel, meta, platform, detectedArch, L, icons }) {
  const available = release.packages.filter((pkg) => pkg.available);
  const detectedSys = platform && detectedArch ? `${platform}-${detectedArch}` : '';
  const osMatches = platform ? available.filter((pkg) => pkg.system.startsWith(`${platform}-`)) : [];
  const rows = [];
  if (available.length === 0) {
    rows.push(
      `<div class="package-note"><span><strong>${escapeHtml(L(`${meta.labelEn} packages unavailable`, `${meta.labelZh} 安装包暂不可用`))}</strong> — ${escapeHtml(L('Check the release page for this channel.', '请前往该通道的发布页查看。'))}</span><a href="${escapeHtml(release.releasePageUrl)}" target="_blank" rel="noopener">${escapeHtml(L('View release', '查看发布页'))}</a></div>`,
    );
    return rows.join('\n');
  }
  for (const pkg of available) {
    const icon = pkg.system.startsWith('win') ? icons.win : icons.apple;
    const suggested = detectedSys
      ? pkg.system === detectedSys
      : osMatches.length === 1 && pkg === osMatches[0];
    const metaText = pkg.sizeMb === null ? pkg.version : `${pkg.version} · ${pkg.sizeMb} MB`;
    rows.push(
      `<a class="package${suggested ? ' suggested' : ''}" data-system="${escapeHtml(pkg.system)}" data-channel="${escapeHtml(channel)}" data-file="${escapeHtml(pkg.file || '')}" download="${escapeHtml(pkg.file || '')}" href="${escapeHtml(pkg.url)}" target="_blank" rel="noopener">${icon}<span class="pkg-info"><strong>${escapeHtml(pkg.label)}</strong><span class="badge-rec"><span lang="en">Recommended</span><span lang="zh-CN">推荐</span></span></span><small>${escapeHtml(metaText)}</small>${icons.download}</a>`,
    );
  }
  const intel = release.packages.find((pkg) => pkg.system === 'mac-x64');
  if (channel === 'canary' && intel && !intel.available) {
    rows.push(
      `<div class="package-note"><span><strong>macOS · Intel</strong> — ${escapeHtml(L('Currently available on Stable only.', '目前仅提供 Stable 版本。'))}</span><button type="button" data-switch-channel="stable">${escapeHtml(L('Switch to Stable', '切换到 Stable'))}</button></div>`,
    );
  }
  return rows.join('\n');
}

export function renderStatusHtml({ status, meta, release, L }) {
  if (status === 'loading') {
    return `<span>${escapeHtml(L(`Checking latest ${meta.labelEn} builds…`, `正在检查最新 ${meta.labelZh} 版本…`))}</span>`;
  }
  if (status === 'error') {
    return (
      `<span>${escapeHtml(L(`Could not refresh ${meta.labelEn} builds.`, `暂时无法刷新 ${meta.labelZh} 版本列表。`))}</span> ` +
      `<button type="button" id="channel-retry">${escapeHtml(L('Retry', '重试'))}</button> · ` +
      `<a href="${escapeHtml(release.releasePageUrl)}" target="_blank" rel="noopener">${escapeHtml(L(`Open ${meta.labelEn} release page`, `打开 ${meta.labelZh} 发布页`))}</a>`
    );
  }
  return '';
}

export function platformHint({ mobile, platform, L }) {
  if (mobile) {
    return L(
      'Cairn runs on a computer. Choose an installer to save or transfer.',
      'Cairn 需要在电脑上运行。选择安装包后可以保存或传到电脑。',
    );
  }
  if (platform === 'mac') {
    return L(
      'Choose the installer for your Mac (Apple silicon or Intel).',
      '选择适合你 Mac 芯片的安装包（Apple 芯片或 Intel）。',
    );
  }
  if (platform === 'win') {
    return L(
      'Windows x64 installer (.exe). Choose your install folder during setup.',
      'Windows x64 安装程序（.exe），安装时可自选目录。',
    );
  }
  return L('Choose your operating system.', '请选择你的操作系统。');
}

export const INSTALL_INSTRUCTIONS = {
  mac: [
    ['Open the downloaded DMG.', '打开下载的 DMG 文件。'],
    ['Drag Cairn to Applications.', '将 Cairn 拖进「应用程序」。'],
    ['Open Cairn and connect a subscription.', '启动 Cairn，连接你的订阅。'],
  ],
  win: [
    [
      'Open the downloaded setup installer (.exe) and choose your install folder.',
      '打开下载的安装程序（.exe），可自选安装目录。',
    ],
    ['Follow the installer prompts.', '按安装向导完成安装。'],
    ['Launch Cairn and connect your account.', '打开 Cairn，连接账号。'],
  ],
  linux: [
    ['Extract the tar.gz archive.', '解压 tar.gz 文件。'],
    ['Use a graphical desktop with Git installed.', '使用装有 Git 的图形桌面环境。'],
    ['Run Cairn from the extracted directory.', '从解压目录运行 Cairn。'],
  ],
};
