import { desks } from './desks.js';
import { productWindow } from './window.js';
import { marker } from './marker.js';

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
const packages = [...document.querySelectorAll('#packages .package')];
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
let chosen;
const getPackage = (id) => packages.find((n) => n.dataset.system === id);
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
    a.href = chosen.href;
    a.download = chosen.download;
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = chosen.querySelector('strong').textContent;
    a.removeAttribute('aria-haspopup');
  });
}
async function detect() {
  if (!platform || chosen) return;
  let arch = '';
  try {
    const hint = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
    if (hint?.bitness === '64')
      arch = hint.architecture === 'arm' ? 'arm64' : hint.architecture === 'x86' ? 'x64' : '';
  } catch {}
  if (!arch && /Linux x86_64|Win64; x64/.test(navigator.userAgent)) arch = 'x64';
  if (!arch && /Mac.*ARM64/i.test(navigator.userAgent)) arch = 'arm64';
  chosen = getPackage(platform + '-' + arch);
  targets();
}
function display(view) {
  for (const id of ['versions', 'thanks', 'build']) $('#' + id).hidden = id !== view;
  $('#install').setAttribute('aria-labelledby', view === 'versions' ? 'installer' : view + 'Title');
  if (!install.open) present(install);
  install.scrollTop = 0;
  install.querySelector('[data-close]').focus({ preventScroll: true });
}
function versions() {
  const os = platform;
  $('#hint').textContent = mobile
    ? L(
        'Cairn runs on a computer. Choose an installer to save or transfer.',
        'Cairn 需要在电脑上运行。选择安装包后可以保存或传到电脑。',
      )
    : os === 'mac'
      ? L(
          'Choose the installer for your Mac (Apple silicon or Intel).',
          '选择适合你 Mac 芯片的安装包（Apple 芯片或 Intel）。',
        )
      : os === 'win'
        ? L(
            'Windows x64 installer (.exe). Choose your install folder during setup.',
            'Windows x64 安装程序（.exe），安装时可自选目录。',
          )
        : L('Choose your operating system.', '请选择你的操作系统。');
  const osPackages = os ? packages.filter((n) => n.dataset.system.startsWith(os + '-')) : [];
  packages.forEach((n) =>
    n.classList.toggle('suggested', chosen ? n === chosen : osPackages.length === 1 && n === osPackages[0]),
  );
  display('versions');
}
function thank(item) {
  const os = item.dataset.system.split('-')[0];
  $('#requested').textContent = L(
    'Download requested. Check your browser’s downloads.',
    '已请求下载，请查看浏览器的下载列表。',
  );
  $('#filename').textContent = item.dataset.file;
  $('#retry').href = item.href;
  $('#retry').download = item.download;
  const instructions = {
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
  $('#steps').innerHTML = instructions[os].map((s) => '<li>' + say(s) + '</li>').join('');
  $('#gatekeeper-tip').hidden = os !== 'mac';
  display('thanks');
}
each(
  '.get',
  (a) =>
    (a.onclick = (e) => {
      if (!chosen) {
        e.preventDefault();
        versions();
        return;
      }
      thank(chosen);
    }),
);
each('.other', (a) => (a.onclick = () => versions()));
each('[data-install="source"]', (a) => (a.onclick = () => display('build')));
packages.forEach((a) => (a.onclick = () => thank(a)));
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
