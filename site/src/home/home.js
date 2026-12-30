import { windowsFeedbackUrl } from '../lib/desktop-releases.mjs';
import { foldTitle, wheelFollow } from './ink.js';
import { desks } from './desks.js';
import { scrollArt } from './scroll.js';
import { productWindow } from './window.js';
import { marker } from './marker.js';
import {
  buildPackagesMarkup,
  createDownloadController,
  formatTerminalCommands,
  INSTALL_INSTRUCTIONS,
  renderStatusHtml,
} from './downloads.js';

const root = document.documentElement;
const $ = (s) => document.querySelector(s);
const each = (s, fn) => document.querySelectorAll(s).forEach(fn);
const en = () => root.lang === 'en';
const install = $('#install');
install.addEventListener('click', (e) => {
  if (e.target !== install) return;
  const r = install.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    install.close();
});
each('[data-close]', (el) => (el.onclick = () => el.closest('dialog').close()));
const header = $('header');
function scrollState() {
  header.classList.toggle('scrolled', scrollY > 10);
}
scrollState();
addEventListener('scroll', scrollState, { passive: true });
function present(panel) {
  const trigger = document.activeElement.getBoundingClientRect();
  panel.showModal();
  schedule();
  const bounds = panel.getBoundingClientRect();
  const axis = (point, edge, size) =>
    Math.min(100, Math.max(0, (100 * (point - edge)) / size)) + '%';
  panel.style.transformOrigin =
    axis(trigger.x + trigger.width / 2, bounds.x, bounds.width) +
    ' ' +
    axis(trigger.y + trigger.height / 2, bounds.y, bounds.height);
}
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const L = (a, b) => (en() ? a : b);
const say = (pair) => L(...pair);
function readInitialReleases() {
  try {
    const el = $('#release-data');
    if (el && el.textContent) return JSON.parse(el.textContent);
  } catch {}
  return {};
}
const ios =
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const linux = /^Linux/.test(navigator.platform) && !/Android/.test(navigator.userAgent);
const platform = /^Win/.test(navigator.platform) ? 'win' : !ios && /^Mac/.test(navigator.platform) ? 'mac' : '';
if (platform !== 'mac') $('#hint').remove();
const setup = ios ? $('.platforms .iphone') : linux ? $('.platforms .linux') : null;
if (setup) {
  const guide = document.createElement('div');
  guide.className = 'platforms';
  guide.append(setup);
  $('#installer').after(guide);
}
let detectedArch = '';
let chosen = null;
const packagesRoot = $('#packages');
const channelTabs = [...document.querySelectorAll('#channel-tabs [role="tab"]')];
const downloadCtrl = createDownloadController({
  platform,
  initialReleases: readInitialReleases(),
  onChange: () => {
    refreshChosen();
    renderVersions();
  },
});
function heroChannel() {
  return downloadCtrl.getState().channel;
}
function refreshChosen() {
  const sys = platform && detectedArch ? platform + '-' + detectedArch : '';
  chosen = downloadCtrl.selectedPackage(sys);
  targets();
}
function targets() {
  each('.get', (a) => {
    if (setup) {
      a.querySelector('span').textContent = ios
        ? L('iPhone guide', 'iPhone 指南')
        : L('Set up a server', '部署服务端');
      a.href = setup.href;
      a.querySelector('use').setAttribute('href', ios ? '#ui-external-link' : '#ui-terminal');
      const secondary = $('.canary-cta');
      secondary.dataset.openChannel = heroChannel();
      secondary.querySelector('span').textContent = L('Desktop apps', '桌面版下载');
      secondary.querySelector('use').setAttribute('href', '#ui-download');
      return;
    }
    const windows = platform === 'win';
    const canary = heroChannel() === 'canary';
    const allVersions = windows || detectedArch === 'x64' || canary;
    const other = $('.canary-cta');
    other.dataset.openChannel = allVersions ? heroChannel() : 'canary';
    other.querySelector('span').textContent = allVersions ? L('All versions', '所有版本') : L('Try Canary', '试用 Canary');
    other.querySelector('use').setAttribute('href', allVersions ? '#ui-chevron-down' : '#ui-bird');
    $('.downloadPair .other').hidden = allVersions;
    const label = a.querySelector('span');
    if (!chosen && windows && canary) label.textContent = L('Get Windows Canary', '获取 Windows Canary');
    else if (!chosen) label.textContent = L('See downloads', '查看下载选项');
    else if (windows) label.textContent = L('Download Windows ', '下载 Windows ') + downloadCtrl.getState().meta.labelEn;
    else label.textContent = canary ? L('Download Mac Canary', '下载 Mac Canary') : L('Download for Mac', '下载 Mac 版');
    if (!chosen) {
      for (const key of ['download', 'rel', 'target', 'title']) a.removeAttribute(key);
      a.href = '#download';
      return;
    }
    a.href = chosen.url;
    a.download = chosen.file || '';
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = chosen.label;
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
  if (!arch && platform === 'mac' && /Mac.*ARM64/i.test(navigator.userAgent)) arch = 'arm64';
  if (!arch && platform === 'win' && /Win64; x64/i.test(navigator.userAgent)) arch = 'x64';
  detectedArch = arch;
  if (platform === 'mac' && arch) each('#hint .chip-help', (el) => el.remove());
  refreshChosen();
  renderVersions();
}
function displayThanks() {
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
  const statusHtml = renderStatusHtml({ ...state, platform, L });
  statusEl.hidden = !statusHtml;
  statusEl.innerHTML = statusHtml;
  const retryBtn = $('#channel-retry');
  if (retryBtn) retryBtn.onclick = () => downloadCtrl.retry();
  packagesRoot.classList.toggle('windows-first', platform === 'win');
  packagesRoot.innerHTML = !state.release.available && (state.status === 'loading' || state.status === 'error')
    ? ''
    : buildPackagesMarkup({
    release: state.release,
    channel: ch,
    meta: state.meta,
    platform,
    detectedArch,
    L,
  });
  const notes = packagesRoot.querySelector('.build-notes');
  if (notes) $('#channel-desc').append(' ', notes);
  const guide = $('.install-options .sheet-foot a');
  guide.hash = platform === 'win' ? 'windows' : platform;
  packagesRoot.querySelectorAll('a[data-system][download]').forEach((el) => {
    el.onclick = () =>
      thank({
        system: el.dataset.system,
        channel: el.dataset.channel || ch,
        file: el.dataset.file || '',
        version: state.release.packages.find((pkg) => pkg.system === el.dataset.system)?.version,
        url: el.href,
        download: el.download || '',
      });
  });
  packagesRoot.querySelectorAll('[data-switch-channel]').forEach((btn) => {
    btn.onclick = () => downloadCtrl.selectChannel(btn.dataset.switchChannel);
  });
  const macCmdEl = $('#term-cmd-mac');
  if (macCmdEl) macCmdEl.textContent = state.commands.mac;
}
function versions(targetChannel = heroChannel()) {
  if (install.open) install.close();
  downloadCtrl.selectChannel(targetChannel);
  const destination = $('#download');
  if (location.hash !== '#download') history.pushState(null, '', '#download');
  (setup ? $('#channel-tabs') : destination).scrollIntoView({behavior: 'instant'});
  destination.focus({preventScroll:true});
}
let arrivalPlayed = false;
function thank(item) {
  const ch = item.channel === 'canary' ? 'canary' : 'stable';
  const label = ch === 'canary' ? 'Canary' : 'Stable';
  $('#requested').textContent = L(
    'Check your browser’s downloads for the installer.',
    '在浏览器的下载列表中找到安装包。',
  );
  const pill = $('#thanks-channel');
  if (pill) pill.textContent = label;
  $('#filename').textContent = item.file || '';
  const retry = $('#retry');
  retry.href = item.url;
  retry.download = item.download || item.file || '';
  retry.dataset.channel = ch;
  const os = item.system === 'win-x64' ? 'win' : 'mac';
  const help = $('#install .help');
  help.hash = os === 'win' ? 'windows' : 'mac';
  $('#gatekeeper-tip').hidden = os !== 'mac';
  const feedback = $('#install-feedback');
  feedback.hidden = os !== 'win';
  if (os === 'win') feedback.href = windowsFeedbackUrl(ch, item.version);
  $('#steps').innerHTML = INSTALL_INSTRUCTIONS[os]
    .map((s) => '<li>' + say(s) + '</li>')
    .join('');
  const macCmd = formatTerminalCommands(ch).mac;
  each('.gatekeeper-cmd', (el) => {
    el.textContent = macCmd;
  });
  $('#arrival-device').setAttribute('href', '#device-' + item.system);
  displayThanks();
  if (moving() && !arrivalPlayed) {
    arrivalPlayed = true;
    const plane = $('#arrival-plane');
    plane.animate([
      {transform: 'translate(-34px,3px) scale(.6) rotate(-18deg)', opacity: 0},
      {transform: 'translate(13px,-18px) rotate(-5deg)', opacity: 1, offset: .38},
      {transform: 'translate(76px,2px) scale(.34) rotate(42deg)', opacity: 0},
    ], {duration: 880, easing: 'ease-in-out'});
    $('#arrival-device').parentElement.animate([{transform:'scale(1)'},{transform:'scale(1.07)'},{transform:'scale(1)'}], {delay:630,duration:280});
    $('#steps').animate([{opacity:.4,transform:'translateY(5px)'},{opacity:1,transform:'none'}],{duration:260,delay:340,fill:'backwards'});
  }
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
      if (setup) return;
      if (!chosen) {
        e.preventDefault();
        versions();
        return;
      }
      thank({ ...chosen, channel: heroChannel(), download: chosen.file || '' });
    }),
);
each('.other', (a) => (a.onclick = () => versions(install.open ? $('#retry').dataset.channel : heroChannel())));
each('[data-open-channel]', (a) => (a.onclick = () => versions(a.dataset.openChannel || 'canary')));
let hold = false,
  last = 0,
  raf = 0;

const moving = () => !reduced.matches && !hold;
const letterforms = [...document.querySelectorAll('.letters path')];
for (const el of letterforms) el.setAttribute('pathLength', '1');
// A dash a little shorter than its gap leaves no dot of ink where a stroke has not started.
function trace(el, duration, delay = 0) {
  const hidden = { strokeDasharray: '1 1.1', strokeDashoffset: '1.05' };
  const whole = { strokeDasharray: '1 1.1', strokeDashoffset: '0' };
  return el.animate([hidden, whole], {
    duration,
    delay,
    fill: 'backwards',
    easing: 'cubic-bezier(.45,.1,.35,1)',
  });
}
function write() {
  if (!moving()) return;
  for (const el of document.querySelectorAll('h1 .letters g:first-child path')) trace(el, 1900);
}
const signature = $('.signature');
function restPen() {
  signature.style.removeProperty('--pen-x');
  signature.style.removeProperty('--pen-y');
}
signature.addEventListener('pointermove', (event) => {
  if (!moving() || event.pointerType !== 'mouse') return;
  const bounds = signature.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width - 0.5;
  const y = (event.clientY - bounds.top) / bounds.height - 0.5;
  signature.style.setProperty('--pen-x', 12 * x + 'px');
  signature.style.setProperty('--pen-y', 5 * y + 'px');
});
signature.addEventListener('pointerleave', restPen);
const art = scrollArt();
const office = $('.office');
const app = $('.product-window');
app.inert = true;
const expand = $('#enlarge');
const preview = app.closest('figure');
if (document.fullscreenEnabled && preview.requestFullscreen) {
  const enter = expand.getAttribute('aria-label');
  expand.hidden = false;
  expand.title = enter;
  document.addEventListener('fullscreenchange', () => {
    const active = document.fullscreenElement === preview;
    expand.title = active ? expand.dataset.exit : enter;
    expand.setAttribute('aria-label', expand.title);
    art.invalidate();
    schedule();
  });
  expand.onclick = async () => {
    try {
      if (document.fullscreenElement === preview) await document.exitFullscreen();
      else await preview.requestFullscreen();
    } catch {
      if (!document.fullscreenElement) expand.hidden = true;
    }
  };
}
const demo = productWindow(app, { saveData: navigator.connection?.saveData });
const team = desks(office, say);
function renderMotionControl() {
  if (!moving()) {
    team.still();
    restPen();
    art.paint(0, true);
    for (const animation of document.querySelector('main').getAnimations({ subtree: true }))
      animation.cancel();
  }
  root.classList.toggle('paused', hold || reduced.matches);
  each('.skip-motion,.motion', (button) => {
    button.hidden = reduced.matches;
    const label = button.querySelector('span') || button;
    button.querySelector('use')?.setAttribute('href', hold ? '#ui-play' : '#ui-pause');
    label.textContent = hold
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
each('dialog', (dialog) => dialog.addEventListener('toggle', schedule));

function show() {
  targets();
  renderMotionControl();
}
const visible = new Set();
function tick(now) {
  raf = 0;
  if (staticView !== reduced.matches) {
    syncMotion();
    return;
  }
  const still = document.hidden || reduced.matches || hold || !!$('dialog[open]');
  demo.play(!still && visible.has(app));
  if (still) return;
  const dt = last ? Math.min(now - last, 100) : 0;
  last = now;
  const { catchingUp, dispatch } = art.paint(dt, false);
  let running = catchingUp;
  if (visible.has(office) && (dispatch > 0 || team.started())) {
    running = true;
    team.step(dt, dispatch);
  }
  if (running) raf = requestAnimationFrame(tick);
  else last = 0;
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
renderVersions();
wheelFollow(()=>moving() && !document.fullscreenElement && !$('dialog[open]') && !document.hidden);
foldTitle(moving);
write();
detect();
schedule();
marker();
if (platform === 'win') {
  downloadCtrl.selectChannel('canary');
} else {
  const releaseCheck = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      releaseCheck.disconnect();
      const state = downloadCtrl.getState();
      if (state.status !== 'loading' && state.channel === 'stable') downloadCtrl.selectChannel('stable');
    }
  });
  releaseCheck.observe($('#versions'));
}
document.addEventListener('visibilitychange', () => {
  const state = downloadCtrl.getState();
  if (!document.hidden && state.channel === 'canary' && state.status !== 'loading' && !install.open) {
    downloadCtrl.retry();
  }
});
function followScroll() {
  art.invalidate();
  if (!raf && moving()) raf = requestAnimationFrame(tick);
}
addEventListener('scroll', followScroll, { passive: true });
const layout = new ResizeObserver(followScroll);
layout.observe(document.body);
layout.observe(office);
addEventListener('resize', followScroll);
const mode = root.dataset.scroll;
const local = mode === 'local';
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
    '.chapter .guideTop,.guides section',
    (n) => reveal.observe(n),
  );
}
