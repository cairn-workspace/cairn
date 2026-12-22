const root = document.documentElement;
const params = new URLSearchParams(location.search);
const $ = (s) => document.querySelector(s);
const each = (s, fn) => document.querySelectorAll(s).forEach(fn);
const en = () => root.lang === 'en';
const theme = () => 'light';
function remember() {
  params.set('lang', en() ? 'en' : 'zh');
  params.delete('theme');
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
const install = $('#install'),
  app = $('#window');
const L = (a, b) => (en() ? a : b);
const say = (pair) => L(...pair);
const svg = (content) =>
  '<svg class="i" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  content +
  '</svg>';
const arrow = svg('<path d="M4 12h16m-7-7 7 7-7 7"/>');
const check = svg('<path d="m4 12 5 5L20 6"/>');
const packages = [...document.querySelectorAll('.package')];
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
function versions(os = platform) {
  $('#hint').textContent = mobile
    ? L(
        'Cairn runs on a computer. Choose an installer to save or transfer.',
        'Cairn 需要在电脑上运行。选择安装包后可以保存或传到电脑。',
      )
    : os === 'mac'
      ? L(
          'Apple silicon (M-series) desktop installer.',
          'Apple 芯片（M 系列）桌面安装包。',
        )
      : os === 'win'
        ? L(
            'Windows x64 MSI installer. Choose your install folder during setup.',
            'Windows x64 MSI 安装包，安装时可自选目录。',
          )
        : L('Choose your operating system.', '请选择你的操作系统。');
  packages.forEach((n) =>
    n.classList.toggle('suggested', !!os && n.dataset.system.startsWith(os + '-')),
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
        'Open the downloaded MSI installer and choose your install folder.',
        '打开下载的 MSI 安装包，可自选安装目录。',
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
each(
  '[data-install]',
  (a) =>
    (a.onclick = () => {
      const k = a.dataset.install;
      if (k === 'source') display('build');
      else versions(['mac', 'win'][Number(k)]);
    }),
);
packages.forEach((a) => (a.onclick = () => thank(a)));
for (const id of ['build', 'thanks']) $('#' + id + ' h2').id = id + 'Title';

function selected(name, value) {
  each('[data-' + name + ']', (el, i) => el.setAttribute('aria-pressed', i === value));
}
function group(name, fn) {
  each('[data-' + name + ']', (el, i) => {
    el.onclick = () => fn(i);
    el.onkeydown = (e) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const list = [...document.querySelectorAll('[data-' + name + ']')];
      const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      list[j].focus();
      fn(j);
    };
  });
}
const beats = [
  ['Cairn routes each request to one agent.', 'Cairn 分派任务，三个助手各接一件。'],
  ['Two quick answers. Claude Code keeps working.', '车次和 CI 直接返回，Claude Code 继续写代码。'],
  [
    'Claude Code delegates three steps on the same branch.',
    'Claude Code 保留上下文，委派三个子任务。',
  ],
  ['Codex reached its limit after four checks.', '跑完第 4 项，Codex 额度用完了。'],
  ['Claude Code gives the last two checks to OpenCode.', 'Claude Code 把剩下两项交给 OpenCode。'],
  ['Claude Code returns the branch for review.', 'Claude Code 汇总结果，分支等你检查。'],
];
let stage = 0,
  hold = false,
  last = 0,
  raf = 0;
const names = ['Pi', 'Devin', 'Claude Code', 'Antigravity', 'Codex', 'OpenCode'];
const agent = (i) => $('#catalog [data-name="' + names[i] + '"] .agent').cloneNode(true);
const artView = $('.intro');

const clamp = (x) => Math.max(0, Math.min(1, x));
const cast = [[0, 1, 2], [0, 1], [3, 4, 5], [4], [4, 5], [2]];
let coverTime = 0,
  started = false;
const stanzas = [...document.querySelectorAll('h1 .stanza')];
const letterforms = [...document.querySelectorAll('h1 .letters path')];
letterforms.forEach((el) => el.setAttribute('pathLength', '1'));
for (const line of stanzas) {
  for (const n of Array.from(line.childNodes)) {
    if (n.nodeType !== 3) continue;
    const frag = document.createDocumentFragment();
    for (const ch of n.textContent) {
      if (ch === ' ') {
        frag.append(' ');
        continue;
      }
      const l = document.createElement('span');
      l.className = 'letter';
      l.textContent = ch;
      frag.append(l);
    }
    n.replaceWith(frag);
  }
}
const covers = [cast[0], cast[2], [4, 2, 5]];
let coverIndex = 0,
  initialized = false;
function lettering(group) {
  const rail = en() ? $('h1 [lang=en] .rail') : $('h1 [lang=zh-CN] .rail');
  if (!rail) return;
  const old = rail.style.width;
  const width = [0, 0.85, 1.23, 1.7][group.length] + 'em';
  rail.replaceChildren(...group.map(agent));
  rail.style.width = width;
  if (reduced.matches || hold || (!visible.has(artView) && initialized)) return;
  if (old && old !== width)
    rail.animate([{ width: old }, { width }], {
      duration: 640,
      easing: 'cubic-bezier(.19,.9,.25,1)',
    });
  for (const [i, el] of [...rail.children].entries()) {
    el.animate(
      [
        { transform: 'translateY(130%) rotate(24deg)', opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 500, delay: 110 * i, fill: 'backwards', easing: 'cubic-bezier(.18,.84,.24,1)' },
    );
  }
  for (const l of stanzas.filter((n) => n.parentElement.lang === root.lang)) {
    l.querySelectorAll('.letter').forEach((n, i) =>
      n.animate(
        [{ translate: '0 0' }, { translate: '0 -.078em', offset: 0.44 }, { translate: '0 0' }],
        { duration: 620, delay: i * 42, easing: 'ease-in-out' },
      ),
    );
  }
  if (stage === 0 || stage === 2)
    for (const el of letterforms)
      el.animate(
        [
          { strokeDasharray: '1 1', strokeDashoffset: '1' },
          { strokeDasharray: '1 1', strokeDashoffset: '0' },
        ],
        { duration: 950, easing: 'ease-out' },
      );
}
function artBeat() {
  $('.folio').textContent = '0' + (stage + 1) + ' / 06';
  $('.cast').replaceChildren(...cast[stage].map(agent));
  lettering(!started && !reduced.matches ? covers[coverIndex] : cast[stage]);
}
function transfer() {
  if (!stanzas.length) return;
  const r = artView.getBoundingClientRect();
  const t = hold || reduced.matches ? 0 : clamp((90 - r.top) / (r.height * 0.8 + 45));
  const q = t * t * (3 - 2 * t);
  stanzas.forEach((n, i) => (n.style.translate = (i % 2 ? -1 : 1) * q * 12 + 'vw 0'));
}
function appear(el) {
  if (!hold && !reduced.matches && initialized)
    el.animate(
      [
        { opacity: 0.38, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 280, easing: 'cubic-bezier(.2,.75,.3,1)' },
    );
}
let expanded = params.get('eco') === 'compact',
  live = false;
const find = $('#find');
const ensemble = $('#ensemble');
const voices = $('.voices');
const cue = $('#cue');
const roles = [4, 2, 5].map((i) => {
  const voice = document.createElement('div');
  const badge = document.createElement('div');
  const title = document.createElement('strong');
  const status = document.createElement('small');
  badge.append(agent(i));
  title.textContent = names[i];
  voice.append(badge, title, status);
  voices.append(voice);
  return { voice, status };
});
const routes = [0, 1].map((side) => {
  const ns = 'http://www.w3.org/2000/svg';
  const route = document.createElementNS(ns, 'svg');
  route.setAttribute('viewBox', '0 -90 300 180');
  route.setAttribute('preserveAspectRatio', 'none');
  route.classList.add('route');
  const paths = [];
  for (let i = -10; i <= 10; i++) {
    const path = document.createElementNS(ns, 'path');
    const t = i / 10;
    const y = (side ? -1 : 1) * (36 + 77 * t);
    const v = (side ? 1 : -1) * (36 + 68 * t);
    path.setAttribute('d', 'M0 0 C58 0 65 ' + y + ' 150 ' + t * 14 + ' C235 ' + v + ' 242 0 300 0');
    path.setAttribute('vector-effect', 'non-scaling-stroke');
    path.setAttribute('pathLength', '1');
    route.append(path);
    paths.push(path);
  }
  const beam = paths[10].cloneNode();
  beam.classList.add('beam');
  route.append(beam);
  voices.append(route);
  return { route, beam };
});
let scoreTime = 0,
  lastCue = -1;
const parts = [
  [
    0,
    0,
    -1,
    ['Running', '测试中'],
    ['Assigning', '委派测试'],
    ['Review', '审查代码'],
    ['Claude Code sends six checks to Codex.', 'Claude Code 把六项测试交给 Codex。'],
  ],
  [
    3000,
    0,
    1,
    ['4/6 · Limit', '4/6 · 限额'],
    ['Receiving', '保留进度'],
    ['Review', '审查代码'],
    ['Codex returns four passes at its limit.', 'Codex 额度用完，交回四项通过记录。'],
  ],
  [
    5600,
    1,
    1,
    ['4/6', '通过 4 项'],
    ['Reassigning', '转交余项'],
    ['Running', '接手测试'],
    ['OpenCode resumes at check five.', 'OpenCode 从第 5 项接着跑。'],
  ],
  [
    8900,
    1,
    -1,
    ['4/6', '通过 4 项'],
    ['6/6 · Ready', '汇总 6/6'],
    ['2/2', '通过 2 项'],
    ['All six passed on the same branch.', '结果回到 Claude Code，六项全部通过。'],
  ],
];
function score(force = false) {
  const still = reduced.matches;
  const step = still ? 3 : parts.findLastIndex((part) => scoreTime >= part[0]);
  const [time, active, direction, ...copy] = parts[step];
  if (force || lastCue !== step) {
    lastCue = step;
    cue.textContent = say(copy[3]);
    appear(cue);
    roles.forEach(({ voice, status }, i) => {
      status.textContent = say(copy[i]);
      voice.classList.toggle('sounding', i === (direction === 1 ? active + 1 : active) || still);
    });
    routes.forEach(({ route }, i) => route.classList.toggle('speaking', i === active || still));
    each('#catalog>div', (n) =>
      n.classList.toggle('featured', !still && n.dataset.name === names[[4, 2, 5, 2][step]]),
    );
  }
  const p = clamp((scoreTime - time) / 2100);
  if (!force && p === 1 && routes[active].beam.style.opacity === '0') return;
  routes.forEach(({ beam }, i) => {
    beam.style.opacity = i === active && !still && p < 1 ? Math.sin(p * Math.PI) : 0;
    beam.style.strokeDashoffset = 0.22 - (direction === 1 ? p : 1 - p) * 1.22;
  });
}
function access(n) {
  return n.dataset.live === 'true'
    ? L('Connected via Cairn Runner', '已接入 · 通过 Cairn Runner 调度')
    : L('Planned integration', '规划接入');
}
const hint = $('#agentHint');
function resetHint() {
  hint.hidden = true;
}
function hintFor(n) {
  hint.textContent = n.dataset.name + ' · ' + access(n);
  hint.hidden = false;
  const rect = n.getBoundingClientRect();
  const parent = $('#agents').getBoundingClientRect();
  const half = hint.offsetWidth / 2;
  hint.style.left =
    Math.min(parent.width - half, Math.max(half, rect.left - parent.left + rect.width / 2)) + 'px';
  hint.style.top = rect.top - parent.top - 10 + 'px';
}
each('#catalog>div', (n) => {
  n.tabIndex = 0;
  n.setAttribute('role', 'img');
  n.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'mouse') hintFor(n);
  });
  n.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse') resetHint();
  });
  n.onfocus = () => hintFor(n);
  n.onclick = () => hintFor(n);
  n.onblur = resetHint;
  n.onkeydown = (e) => {
    if (e.key === 'Escape') resetHint();
  };
});
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#catalog>div')) resetHint();
});
window.addEventListener('resize', resetHint);
function catalog() {
  resetHint();
  score(true);
  const word = find.value.trim().toLowerCase();
  let matches = 0;
  each('#catalog>div', (n) => {
    const ok = (!live || n.dataset.live === 'true') && n.dataset.name.toLowerCase().includes(word);
    n.querySelector('small')?.remove();
    if (ok && word) {
      const state = document.createElement('small');
      state.textContent =
        n.dataset.live === 'true' ? L('Available', '已接入') : L('Planned', '规划中');
      n.append(state);
    }
    n.setAttribute('aria-label', n.dataset.name + ' · ' + access(n));
    n.hidden = !ok || (++matches > 16 && !expanded && !word);
    if (!word && !live && n.dataset.live === 'true') {
      const tick = document.createElement('small');
      tick.className = 'live';
      tick.innerHTML = check;
      tick.title = L('Available now', '已接入');
      n.append(tick);
    }
  });
  $('#managed').setAttribute('aria-pressed', live);
  find.placeholder = L('Find an agent', '搜索助手');
  $('#managed').textContent = live ? L('Show all', '显示全部') : L('Available only', '仅看已接入');
  $('#all').hidden = matches <= 16 || !!word;
  $('#all').textContent = expanded
    ? L('Show fewer', '收起')
    : L('Explore all 50', '展开全部 50 个');
  $('#count').textContent = word
    ? matches
      ? L(matches + ' matches', matches + ' 个结果')
      : live
        ? L(
            'No match. Select “Show all” to include planned agents.',
            '暂无匹配。点「显示全部」可查看规划中的助手。',
          )
        : L('No match. Try another name or explore ACP.', '没有找到，试试其他名称或了解 ACP 接入。')
    : live
      ? L('Six managed agents available today.', '目前可以直接调度这 6 个助手。')
      : L(
          '✓ 6 available today · 44 planned integrations',
          '✓ 当前已接入 6 个 · 另有 44 个规划接入',
        );
}
find.oninput = catalog;
$('#managed').onclick = () => {
  live = !live;
  catalog();
};
$('#all').onclick = () => {
  expanded = !expanded;
  catalog();
  if (!expanded) $('#agents').scrollIntoView();
};
const modeB = params.get('try') === 'route';
const views = [...document.querySelectorAll('[data-surface]')].map((el) => ({
  el,
  kind: el.dataset.surface,
  time: 0,
  manual: false,
  reading: false,
  hover: false,
  ready: false,
  locked: false,
  tab: 0,
  prev: '',
}));
const [story, setup, remote] = views;
story.time = 10000;
const bentoViews = [...document.querySelectorAll('[data-bento]')].map((el) => ({
  el,
  kind: 'bento-' + el.dataset.bento,
  ready: false,
  choice: null,
}));
function renderBento(bv) {
  if (!bv.ready) return;
  bv.el.contentWindow.presentState({
    kind: bv.kind,
    choice: bv.choice,
    lang: root.lang,
    light: true,
    reduced: reduced.matches,
    static: hold || reduced.matches,
  });
}
function mountBento(bv) {
  bv.el.srcdoc =
    '<!doctype html><html class="light bento-iframe" lang="' +
    root.lang +
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/home-demo/product.css"><script defer src="/home-demo/render.js"></script></head><body style="background:transparent"><svg width="0" height="0" aria-hidden="true" style="position:absolute"><defs id="symbols"></defs></svg><div id="root"></div></body></html>';
}
for (const bv of bentoViews) {
  bv.el.addEventListener('intent', ({ detail }) => {
    if (detail.action === 'choice') {
      bv.choice = detail.value;
      renderBento(bv);
    }
  });
  bv.el.addEventListener('ready', () => {
    bv.ready = true;
    renderBento(bv);
  });
}
let cycle = 0;
const events = [
  [0, { stage: 0, tasks: 0, train: false, ci: false, lines: 0, count: 0 }],
  [560, { tasks: 1 }],
  [1060, { tasks: 2 }],
  [1610, { tasks: 3 }],
  [3000, { train: true }],
  [3770, { stage: 1, ci: true }],
  [4570, { lines: 1 }],
  [5150, { lines: 2 }],
  [5670, { lines: 3 }],
  [6460, { lines: 4 }],
  [7060, { lines: 5 }],
  [8950, { stage: 2 }],
  [9850, { count: 1 }],
  [10750, { count: 2 }],
  [11850, { count: 3 }],
  [13200, { stage: 3, count: 4 }],
  [16050, { stage: 4 }],
  [17600, { count: 5 }],
  [19300, { count: 6 }],
  [20700, { stage: 5 }],
];
const snapshots = [];
for (const [at, patch] of events) snapshots.push({ ...snapshots.at(-1), ...patch, at });
function stateOf(view) {
  const t = view.time;
  if (view === story) {
    const event = snapshots.findLast((step) => step.at <= (reduced.matches ? Infinity : t));
    return {
      ...event,
      cycle,
      task: view.task,
      variant: modeB ? 'b' : 'a',
      take: view.take ?? 5,
      review: view.review,
      busy: !!view.reviewing && t < view.reviewing && !hold && !reduced.matches,
    };
  }
  const config = view === setup;
  const duration = config ? 6200 : 9050;
  const tab =
    view.manual || reduced.matches ? view.tab : Math.floor(t / duration) % (config ? 3 : 2);
  const at = view.manual || reduced.matches ? duration : t % duration;
  return {
    tab,
    sent: view.undone ? 0 : [1750, 2210, 2670].filter((ms) => at >= ms).length,
    turn: [700, 1950, 3810, 4630, 6050].filter((ms) => at >= ms).length,
  };
}
function render(view, force = false) {
  const data = stateOf(view);
  if (view === story) {
    if (force || stage !== data.stage) {
      stage = data.stage;
      cast[4] = [4, data.take];
      cast[5] = [data.review ?? 2];
      artBeat();
      const desc =
        data.review != null
          ? L(
              names[data.review] + ' reviews the draft.',
              '由 ' + names[data.review] + ' 复查离线草稿。',
            )
          : say(beats[stage]).replace('OpenCode', names[data.take]);
      $('.caption').style.setProperty('--step', String((stage + 1) / 6));
      $('#beat').textContent = desc;
      appear($('#beat'));
    }
    if (view.manual && !view.locked && data.stage === 5 && !data.busy) view.locked = true;
  }
  if (!view.ready) return;
  const key = view === story ? data.at : data.tab + '-' + (view === setup ? data.sent : data.turn);
  if (!force && view.prev === key && (!view.reviewing || data.busy)) return;
  if (!data.busy) view.reviewing = 0;
  view.prev = key;
  if (view !== story) selected(view === setup ? 'config' : 'chat', data.tab);
  view.el.contentWindow.presentState({
    ...data,
    kind: view.kind,
    manual: view.manual,
    reading: view.reading,
    lang: root.lang,
    light: true,
    reduced: reduced.matches,
    static: hold || reduced.matches,
  });
}
function renderAll() {
  root.classList.toggle('paused', hold || reduced.matches);
  $('.skip-motion').hidden = reduced.matches;
  $('.skip-motion').textContent = hold
    ? L('Resume animations', '恢复页面动效')
    : L('Pause animations', '暂停页面动效');
  for (const view of views) render(view, true);
  for (const bv of bentoViews) renderBento(bv);
}
function choose(view, action, value) {
  if (action === 'pause') {
    hold = !hold;
    renderAll();
    schedule();
    return;
  }
  if (action === 'reset') {
    Object.assign(story, {
      time: 0,
      manual: false,
      review: null,
      reviewing: 0,
      take: 5,
      task: null,
      locked: false,
    });
    cycle++;
  } else if (action === 'task') {
    view.hover = false;
    view.reading = false;
    view.task = value;
    view.locked = true;
  } else if (action === 'back') {
    view.task = null;
    view.hover = false;
    view.reading = false;
    view.locked = view.manual && view.time >= 20700 && !view.reviewing;
  } else if (action === 'review' || action === 'take') {
    const review = action === 'review';
    Object.assign(story, {
      hover: false,
      reading: false,
      task: null,
      manual: true,
      review: review ? value : null,
      reviewing: review ? 21900 : 0,
      take: review ? 5 : value,
      time: review ? 20700 : 16050,
      locked: false,
    });
  } else {
    const stateTab = stateOf(view).tab;
    view.manual = view.locked = true;
    view.tab = action === 'tab' ? value : stateTab;
    view.undone = action === 'undo';
  }
  render(view, true);
  watchWindow();
  schedule();
}
for (const view of views) {
  const frame = view.el;
  frame.addEventListener('intent', ({ detail }) => choose(view, detail.action, detail.value));
  frame.addEventListener('ready', () => {
    view.ready = true;
    const doc = frame.contentDocument;
    let timer;
    doc.addEventListener('pointerover', (e) => {
      if (
        e.pointerType !== 'mouse' ||
        !e.target.closest(
          '[data-slot=task-row],[data-testid=chief-task-ref],.receipt button,.stream pre',
        )
      )
        return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        view.hover = !!doc.querySelector(
          '[data-slot=task-row]:hover,[data-testid=chief-task-ref]:hover,.receipt button:hover,.stream pre:hover',
        );
        schedule();
      }, 200);
    });
    doc.addEventListener('pointerout', () => {
      clearTimeout(timer);
      view.hover = false;
      schedule();
    });
    function reading() {
      view.reading =
        !!doc.getSelection()?.toString() ||
        !!doc.activeElement?.matches(
          '[data-slot=task-row]:focus-visible,[data-testid=chief-task-ref]:focus-visible,.receipt button:focus-visible',
        );
      schedule();
    }
    doc.addEventListener('focusin', reading);
    doc.addEventListener('focusout', () => queueMicrotask(reading));
    doc.addEventListener('selectionchange', reading);
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && view.task != null) choose(view, 'back');
    });
    render(view, true);
    schedule();
  });
}
function mount(view) {
  view.el.srcdoc =
    '<!doctype html><html lang="' +
    root.lang +
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/home-demo/product.css"><script defer src="/home-demo/render.js"></script></head><body><svg width="0" height="0" aria-hidden="true" style="position:absolute"><defs id="symbols"></defs></svg><div id="root"></div></body></html>';
}
const near = new IntersectionObserver(
  (entries) => {
    for (const e of entries)
      if (e.isIntersecting) {
        near.unobserve(e.target);
        mount(views.find((v) => v.el === e.target));
      }
  },
  { rootMargin: '480px' },
);
for (const v of views) mount(v);
for (const bv of bentoViews) mountBento(bv);
group('config', (i) => choose(setup, 'tab', i));
group('chat', (i) => choose(remote, 'tab', i));
$('.skip-motion').onclick = () => choose(story, 'pause');
install.addEventListener('close', schedule);

function show() {
  catalog();
  targets();
  renderAll();
}
each('nav a', (a) => (a.onclick = closeNav));
const visible = new Set();
function tick(now) {
  raf = 0;
  if (staticView !== reduced.matches) {
    syncMotion();
    return;
  }
  if (document.hidden || reduced.matches || hold || install.open) return;
  const dt = last ? Math.min(now - last, 100) : 0;
  last = now;
  let running = false;
  for (const view of views) {
    if (!view.ready || !visible.has(view.el) || view.locked || view.reading || view.hover) continue;
    if (view === story && !started) {
      started = true;
      artBeat();
    }
    view.time += dt;
    if (view === story && !view.manual && view.time >= 28000) {
      view.time = 0;
      cycle++;
    }
    running = true;
    render(view);
  }
  if (!started && visible.has(artView)) {
    running = true;
    coverTime += dt;
    if (coverTime >= 3300) {
      coverTime = 0;
      coverIndex = (coverIndex + 1) % covers.length;
      lettering(covers[coverIndex]);
    }
  }
  if (visible.has(ensemble)) {
    running = true;
    scoreTime = (scoreTime + dt) % 12900;
    score();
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
for (const el of [artView, ensemble, setup.el, remote.el]) watch.observe(el);
function watchWindow() {
  const bounds = app.getBoundingClientRect();
  const top = header.getBoundingClientRect().bottom;
  const portion = Math.max(0, Math.min(innerHeight, bounds.bottom) - Math.max(top, bounds.top));
  const threshold = started ? 0.45 : 0.68;
  const inFocus = started || bounds.top <= Math.max(top + 200, innerHeight * 0.48);
  const ready =
    (story.manual && portion > 0) ||
    (inFocus && portion >= Math.min(innerHeight - top, bounds.height) * threshold);
  if (visible.has(app) === ready) return;
  if (ready) visible.add(app);
  else visible.delete(app);
  schedule();
}
new ResizeObserver(watchWindow).observe(app);
document.addEventListener('visibilitychange', schedule);
addEventListener('resize', scrollEffects);
let staticView = reduced.matches;
function syncMotion() {
  if (staticView === reduced.matches) return;
  staticView = reduced.matches;
  hold = false;
  show();
}
reduced.addEventListener('change', syncMotion);
show();
detect();
schedule();
initialized = true;

const sections = [...document.querySelectorAll('nav a[href^="#"]')].map((a) => [a, $(a.hash)]);

const mode = root.dataset.scroll;
const local = mode === 'local';
function scrollEffects() {
  watchWindow();
  transfer();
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
    '.chapter .copy,.chapter .guideTop,.chapter.center h2,.chapter .setting,.chapter .exchange,.guides a',
    (n) => reveal.observe(n),
  );
}
