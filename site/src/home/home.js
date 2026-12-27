import { desks } from './desks.js';
import { productWindow } from './window.js';
import { marker } from './marker.js';
import {
  buildPackagesMarkup,
  createDownloadController,
  formatTerminalCommands,
  INSTALL_INSTRUCTIONS,
  platformHint,
  renderStatusHtml,
} from './downloads.js';
import { APPLE_ICON, DOWNLOAD_ICON, WINDOWS_ICON } from '../lib/desktop-releases.mjs';

const root = document.documentElement;
const params = new URLSearchParams(location.search);
const $ = (s) => document.querySelector(s);
const each = (s, fn) => document.querySelectorAll(s).forEach(fn);
const en = () => root.lang === 'en';
const theme = () => (root.classList.contains('light') ? 'light' : 'dark');
function remember() {
  params.set('lang', en() ? 'en' : 'zh');
  params.set('theme', theme());
  history.replaceState(null, '', location.pathname + '?' + params + location.hash);
  show();
}
function closeNav() {
  $('header').classList.remove('open');
  $('#menu').setAttribute('aria-expanded', 'false');
}
$('#menu').onclick = () =>
  $('#menu').setAttribute('aria-expanded', $('header').classList.toggle('open'));
document.addEventListener('click', (e) => {
  if (!e.target.closest('header')) closeNav();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('header').classList.contains('open')) {
    closeNav();
    $('#menu').focus();
  }
});
$('#lang').onclick = () => {
  const next = en() ? 'zh' : 'en';
  try {
    localStorage.setItem('cairn-lang', next);
  } catch {}
  const url = new URL(location.href);
  url.pathname = next === 'zh' ? '/zh-cn/' : '/';
  url.searchParams.set('lang', next);
  location.assign(url);
};
$('#theme').onclick = () => {
  const update = () => {
    root.classList.toggle('light');
    const next = theme();
    root.dataset.theme = next;
    try {
      localStorage.setItem('starlight-theme', next);
    } catch {}
    remember();
  };
  if (
    !hold &&
    document.startViewTransition &&
    !matchMedia('(prefers-reduced-motion:reduce)').matches
  )
    document.startViewTransition(update);
  else update();
};
each(
  'dialog',
  (d) =>
    (d.onclick = (e) => {
      const r = d.getBoundingClientRect();
      if (
        e.target === d &&
        (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
      )
        d.close();
    }),
);
each('[data-close]', (el) => (el.onclick = () => el.closest('dialog').close()));
$('#copy').onclick = async function () {
  const old = this.innerHTML;
  try {
    await navigator.clipboard.writeText($('pre').textContent);
    this.textContent = en() ? 'Copied' : '已复制';
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('pre'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    this.textContent = en() ? 'Selected for manual copy' : '已选中，请手动复制';
  }
  this.disabled = true;
  setTimeout(() => {
    this.disabled = false;
    this.innerHTML = old;
  }, 1800);
};
const header = $('header');
function scrollState() {
  header.classList.toggle('scrolled', scrollY > 10);
}
scrollState();
addEventListener('scroll', scrollState, { passive: true });
function present(panel) {
  const trigger = document.activeElement.getBoundingClientRect();
  panel.showModal();
  const bounds = panel.getBoundingClientRect();
  const axis = (point, edge, size) =>
    Math.min(100, Math.max(0, (100 * (point - edge)) / size)) + '%';
  panel.style.transformOrigin =
    axis(trigger.x + trigger.width / 2, bounds.x, bounds.width) +
    ' ' +
    axis(trigger.y + trigger.height / 2, bounds.y, bounds.height);
}
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const install = $('#install');
const L = (a, b) => (en() ? a : b);
const say = (pair) => L(...pair);
const svg = (content) =>
  '<svg class="i" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  content +
  '</svg>';
const arrow = svg('<path d="M4 12h16m-7-7 7 7-7 7"/>');
function readInitialReleases() {
  try {
    const el = $('#release-data');
    if (el && el.textContent) return JSON.parse(el.textContent);
  } catch {}
  return {};
}
const mobile =
  /Android|iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const platform = mobile
  ? ''
  : /^Mac/.test(navigator.platform)
    ? 'mac'
    : /^Win/.test(navigator.platform)
      ? 'win'
      : /^Linux/.test(navigator.platform)
        ? 'linux'
        : '';
let detectedArch = '';
let chosen = null;
const packagesRoot = $('#packages');
const channelTabs = [...document.querySelectorAll('#channel-tabs [role="tab"]')];
const downloadCtrl = createDownloadController({
  initialReleases: readInitialReleases(),
  onChange: () => {
    refreshChosen();
    if (install.open && !$('#versions').hidden) renderVersions();
  },
});
function refreshChosen() {
  const sys = platform && detectedArch ? platform + '-' + detectedArch : '';
  chosen = sys ? downloadCtrl.getPackage('stable', sys) : null;
  targets();
}
function targets() {
  each('.get', (a) => {
    a.querySelector('span').textContent = chosen
      ? L('Download for ', '下载 ') +
        { mac: 'Mac', win: 'Windows', linux: 'Linux' }[platform] +
        L('', ' 版')
      : mobile
        ? L('Get the desktop app', '获取桌面版')
        : L('Download Cairn', '下载 Cairn');
    if (!chosen) {
      a.setAttribute('aria-haspopup', 'dialog');
      return;
    }
    a.href = chosen.url;
    a.download = chosen.file || '';
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = chosen.label;
    a.removeAttribute('aria-haspopup');
  });
}
async function detect() {
  if (!platform || detectedArch) return;
  let arch = '';
  try {
    const hint = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
    if (hint?.bitness === '64')
      arch = hint.architecture === 'arm' ? 'arm64' : hint.architecture === 'x86' ? 'x64' : '';
  } catch {}
  if (!arch && /Linux x86_64|Win64; x64/.test(navigator.userAgent)) arch = 'x64';
  if (!arch && /Mac.*ARM64/i.test(navigator.userAgent)) arch = 'arm64';
  detectedArch = arch;
  refreshChosen();
}
function display(view) {
  for (const id of ['versions', 'thanks', 'build']) $('#' + id).hidden = id !== view;
  $('#install').setAttribute('aria-labelledby', view === 'versions' ? 'installer' : view + 'Title');
  if (!install.open) present(install);
  install.scrollTop = 0;
  install.querySelector('[data-close]').focus({ preventScroll: true });
}
function renderVersions() {
  const state = downloadCtrl.getState();
  const ch = state.channel;
  for (const tab of channelTabs) {
    const active = tab.dataset.channel === ch;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  $('#channel-desc').textContent = L(state.meta.descEn, state.meta.descZh);
  const statusEl = $('#channel-status');
  const statusHtml = renderStatusHtml({ status: state.status, meta: state.meta, release: state.release, L });
  statusEl.hidden = !statusHtml;
  statusEl.innerHTML = statusHtml;
  const retryBtn = $('#channel-retry');
  if (retryBtn) retryBtn.onclick = () => downloadCtrl.retry();
  $('#hint').textContent = platformHint({ mobile, platform, L });
  packagesRoot.innerHTML = buildPackagesMarkup({
    release: state.release,
    channel: ch,
    meta: state.meta,
    platform,
    detectedArch,
    L,
    icons: { apple: APPLE_ICON, win: WINDOWS_ICON, download: DOWNLOAD_ICON },
  });
  packagesRoot.querySelectorAll('.package').forEach((el) => {
    el.onclick = () =>
      thank({
        system: el.dataset.system,
        channel: el.dataset.channel || ch,
        file: el.dataset.file || '',
        url: el.href,
        download: el.download || '',
      });
  });
  packagesRoot.querySelectorAll('[data-switch-channel]').forEach((btn) => {
    btn.onclick = () => downloadCtrl.selectChannel(btn.dataset.switchChannel);
  });
  const macCmdEl = $('#term-cmd-mac');
  const winCmdEl = $('#term-cmd-win');
  if (macCmdEl) macCmdEl.textContent = state.commands.mac;
  if (winCmdEl) winCmdEl.textContent = state.commands.win;
}
function versions(targetChannel = 'stable') {
  renderVersions();
  display('versions');
  downloadCtrl.selectChannel(targetChannel);
}
function thank(item) {
  const ch = item.channel === 'canary' ? 'canary' : 'stable';
  const os = (item.system || '').split('-')[0] || 'mac';
  const label = ch === 'canary' ? 'Canary' : 'Stable';
  $('#requested').textContent = L(
    `Download requested (${label}). Check your browser’s downloads.`,
    `已请求下载（${label}），请查看浏览器的下载列表。`,
  );
  const pill = $('#thanks-channel');
  if (pill) pill.textContent = label;
  $('#filename').textContent = item.file || '';
  const retry = $('#retry');
  retry.href = item.url;
  retry.download = item.download || item.file || '';
  retry.dataset.channel = ch;
  $('#steps').innerHTML = (INSTALL_INSTRUCTIONS[os] || INSTALL_INSTRUCTIONS.mac)
    .map((s) => '<li>' + say(s) + '</li>')
    .join('');
  $('#gatekeeper-tip').hidden = os !== 'mac';
  const macCmd = formatTerminalCommands(ch).mac;
  each('.gatekeeper-cmd', (el) => {
    el.textContent = macCmd;
  });
  display('thanks');
}
each('.term-copy', (btn) => {
  btn.onclick = async function () {
    const target = $('#' + this.dataset.copyTarget);
    if (!target) return;
    const old = this.innerHTML;
    try {
      await navigator.clipboard.writeText(target.textContent);
      this.textContent = L('Copied', '已复制');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(target);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      this.textContent = L('Selected', '已选中');
    }
    this.disabled = true;
    setTimeout(() => {
      this.disabled = false;
      this.innerHTML = old;
    }, 1500);
  };
});
channelTabs.forEach((tab, idx) => {
  tab.onclick = () => downloadCtrl.selectChannel(tab.dataset.channel);
  tab.onkeydown = (e) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % channelTabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + channelTabs.length) % channelTabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = channelTabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    channelTabs[next].focus();
    downloadCtrl.selectChannel(channelTabs[next].dataset.channel);
  };
});
each(
  '.get',
  (a) =>
    (a.onclick = (e) => {
      if (!chosen) {
        e.preventDefault();
        versions();
        return;
      }
      thank({ ...chosen, channel: 'stable', download: chosen.file || '' });
    }),
);
each('.other', (a) => (a.onclick = () => versions('stable')));
each('[data-open-channel]', (a) => (a.onclick = () => versions(a.dataset.openChannel || 'canary')));
each('[data-install="source"]', (a) => (a.onclick = () => display('build')));
for (const id of ['build', 'thanks']) $('#' + id + ' h2').id = id + 'Title';

let hold = false,
  last = 0,
  raf = 0;

const moving = () => !reduced.matches && !hold;
const letterforms = [...document.querySelectorAll('.letters path')];
letterforms.forEach((el) => el.setAttribute('pathLength', '1'));
// A dash a little shorter than its gap leaves no dot of ink where a stroke has not started.
function trace(el, duration, delay = 0) {
  const hidden = { strokeDasharray: '1 1.1', strokeDashoffset: '1.05' };
  const whole = { strokeDasharray: '1 1.1', strokeDashoffset: '0' };
  el.animate([hidden, whole], {
    duration,
    delay,
    fill: 'backwards',
    easing: 'cubic-bezier(.45,.1,.35,1)',
  });
}
function write() {
  if (!moving()) return;
  document.querySelectorAll('h1 .letters path').forEach((el) => trace(el, 1900));
}
// Drawings below the first screen wait blank, then draw themselves once.
const drawings = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      drawings.unobserve(target);
      target.classList.remove('blank');
      if (!moving()) continue;
      const took = target.matches('.letters') ? 1700 : 900;
      for (const el of target.querySelectorAll('path'))
        trace(el, took, Number(el.closest('[data-after]')?.dataset.after ?? 0));
      for (const el of target.querySelectorAll('.icon'))
        el.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 400,
          delay: 700,
          fill: 'backwards',
        });
    }
  },
  { threshold: 0.4 },
);
const office = $('.office');
const app = $('.product-window');
const demo = productWindow(app, { saveData: navigator.connection?.saveData });
const team = desks(office, say);
function renderMotionControl() {
  root.classList.toggle('paused', hold || reduced.matches);
  each('.skip-motion,.motion', (button) => {
    button.hidden = reduced.matches;
    button.textContent = hold
      ? L('Resume animations', '恢复页面动效')
      : L('Pause animations', '暂停页面动效');
  });
}
each('.skip-motion,.motion', (button) => {
  button.onclick = () => {
    hold = !hold;
    renderMotionControl();
    schedule();
  };
});
install.addEventListener('close', schedule);

function show() {
  if (reduced.matches) team.still();
  targets();
  write();
  renderMotionControl();
}
each('nav a', (a) => (a.onclick = closeNav));
const visible = new Set();
function tick(now) {
  raf = 0;
  if (staticView !== reduced.matches) {
    syncMotion();
    return;
  }
  const still = document.hidden || reduced.matches || hold || install.open;
  demo.play(!still && visible.has(app));
  if (still) return;
  const dt = last ? Math.min(now - last, 100) : 0;
  last = now;
  let running = false;
  if (visible.has(office)) {
    running = true;
    team.step(dt);
  }
  if (running) raf = requestAnimationFrame(tick);
}
function schedule() {
  cancelAnimationFrame(raf);
  last = 0;
  raf = requestAnimationFrame(tick);
}
const watch = new IntersectionObserver(
  (entries) => {
    entries.forEach((e) => {
      if (e.intersectionRatio >= 0.3) visible.add(e.target);
      else visible.delete(e.target);
    });
    schedule();
  },
  { threshold: [0, 0.3] },
);
for (const el of [office, app]) watch.observe(el);
document.addEventListener('visibilitychange', schedule);
addEventListener('resize', scrollEffects);
let staticView = reduced.matches;
function syncMotion() {
  if (staticView === reduced.matches) return;
  staticView = reduced.matches;
  hold = false;
  show();
  schedule();
}
reduced.addEventListener('change', syncMotion);
show();
detect();
schedule();
marker();
each('.drawing,.signature', (el) => {
  if (moving()) el.classList.add('blank');
  drawings.observe(el);
});

const sections = [...document.querySelectorAll('nav a[href^="#"]')].map((a) => [a, $(a.hash)]);

const mode = root.dataset.scroll;
const local = mode === 'local';
function scrollEffects() {
  let anchor = null;
  for (const [a, el] of sections)
    if (el && el.getBoundingClientRect().top < innerHeight * 0.44) anchor = a;
  for (const [a] of sections) {
    if (anchor === a) a.setAttribute('aria-current', 'location');
    else a.removeAttribute('aria-current');
  }
}
addEventListener('scroll', scrollEffects, { passive: true });
scrollEffects();
if (local) {
  const reveal = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries)
        if (isIntersecting) {
          reveal.unobserve(target);
          if (reduced.matches || hold || target.getBoundingClientRect().top < 0) continue;
          target.animate(
            [
              { opacity: 0.72, translate: '0 12px' },
              { opacity: 1, translate: '0 0' },
            ],
            { duration: 450, easing: 'cubic-bezier(.15,.75,.22,1)' },
          );
        }
    },
    { rootMargin: '0px 0px -3% 0px' },
  );
  each(
    '.chapter .guideTop,.chapter.center h2,.guides section',
    (n) => reveal.observe(n),
  );
}
