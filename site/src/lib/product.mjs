import { RESTING, showing } from '../home/scene.js';
import { GLYPHS } from './product-glyphs.mjs';

const glyph = (name, size = 16) =>
  `<svg class="gl" style="--s:${size}" viewBox="0 0 16 16" fill="none">${GLYPHS[name]}</svg>`;
const agent = (id) => `<svg class="mk ${id}" viewBox="0 0 24 24"><use href="#a-${id}-acp"/></svg>`;
const part = (from, to) =>
  `data-from="${from}" data-to="${to}"${showing(from, to, RESTING) ? '' : ' hidden'}`;
const branch = (last) => `<i class="branch${last ? ' last' : ''}"></i>`;

function words(zh) {
  const L = (en, cn) => (zh ? cn : en);
  return {
    ask: L(
      'The sign-in button is dead in Safari, fix it. And write the changelog.',
      'Safari 里登录按钮点不动，修一下。顺便把更新日志写了。',
    ),
    plan: L(
      'Those are two separate jobs, so two agents are on them now.',
      '这是两件事，我分给两个助手同时做。',
    ),
    ready: L(
      'Sign-in is fixed and tested. The report shows it before and after.',
      '登录修好了，测试也过了。改前改后都在这份报告里。',
    ),
    file: L('Sign-in report.html', '登录修复报告.html'),
    report1: L('Sign-in button in Safari', 'Safari 登录按钮'),
    passed: L('18 tests passed', '18 项测试通过'),
    before: L('Before', '改前'),
    after: L('After', '改后'),
    signin: L('Sign in', '登录'),
    dead: L('Nothing happens', '点了没反应'),
    works: L('Signed in', '登录成功'),
    cause: L('Cause', '原因'),
    answerMe: L('Needs your answer', '需要你回答'),
    question: L('Merge the sign-in fix into main?', '要把登录修复合并到 main 吗？'),
    options: [
      [L('Merge and check it live', '合并到主干并验收上线'), L('Recommended · into main · version d11074f · 2 files', '推荐 · 合到 main · 版本 d11074f · 改了 2 个文件')],
      [L('Open a pull request only', '仅提 PR 暂不合并'), ''],
      [L('Keep working on it', '暂不合并，继续修改'), ''],
    ],
    reply: L('Type an answer, or pick one above…', '输入你的回答，或选上面一项…'),
    skip: L('Skip', '不回答'),
    answer: L('Answer', '回答'),
    commits: L('the last 14 commits', '最近 14 次提交'),
    login: L('Fix sign-in in Safari', '修复 Safari 登录按钮'),
    log: L('Write the changelog', '写更新日志'),
    result: L(
      'A transparent layer was covering the button. I removed it and added a Safari test.',
      '有一层透明遮罩盖住了按钮。已经去掉，并补了一条 Safari 测试。',
    ),
    shipped: L('Merged into main, and sign-in works live.', '已合并到 main，线上登录正常。'),
    dispatching: L('Dispatching a task', '正在派发任务'),
    thoughtLabel: L('Thought', '思考'),
    thoughtDetail: L(
      'Split Safari sign-in fix and changelog into two parallel jobs',
      '把 Safari 登录修复和更新日志拆成两个并行任务',
    ),
    asked: L('How did last night’s tests go?', '昨晚的测试怎么样？'),
    read: L('Read', '读取'),
    edit: L('Edit', '编辑'),
    run: L('Run Command', '运行命令'),
    running: L('Running', '运行中'),
    review: L('Ready for review', '待确认'),
    done: L('Done', '已完成'),
    changes: L('has changes', '有改动'),
    needs: L('Needs input', '待你回答'),
    progress: L('In progress', '进行中'),
    resolved: L('Resolved', '已解决'),
    tasks: L('Tasks', '任务'),
    projects: L('Projects', '项目'),
    placeholder: L(
      'Message, @ a tool or / for commands…',
      '发送消息，@ 提及工具或 / 输入命令…',
    ),
    shop: L('Shop', '小店'),
    research: L('Research', '调研'),
    weekly: L('Weekly', '周报'),
    report: L(
      '312 passed, 2 failed. Both are in checkout, and both time out on the payment page.',
      '312 项通过，2 项没过。都在结账流程，卡在付款页超时。',
    ),
  };
}

function row(w, { title, id, state, tone, last, extra = '' }) {
  return `<div class="row${extra}">${branch(last)}<div class="cell"><span class="who">${agent(id)}${tone ? `<i class="dot ${tone}"></i>` : ''}</span><span class="txt"><b>${title}</b>${state ? `<small>${state}</small>` : ''}</span></div></div>`;
}

const section = (label, counts, body, range) =>
  `<div class="sec" ${range}><p>${glyph('chevron-down')}${label}${counts}</p>${body}</div>`;
const count = (n, range = '') => `<em ${range}>${n}</em>`;

function sidebar(w) {
  const tree = (title, id, tone, last, range) =>
    `<div ${range}>${row(w, { title, id, tone, last, extra: ' slim' })}</div>`;
  return `<aside class="side"><div class="bar"><span class="lights"><i></i><i></i><i></i></span><span class="glass one">${glyph('sidebar-left', 18)}</span><span class="glass">${glyph('monitor', 18)}${glyph('search', 18)}</span></div>
<div class="nav"><p class="item home"><svg class="gl" style="--s:16" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="8.2"><path d="M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60M16 77C26 62 52 25 74 23C96 21 82 50 57 61"/></svg>Coordinator</p>
<p class="group">${w.projects}${glyph('chevron-down')}<span></span>${glyph('plus', 12)}</p>
<p class="item">${glyph('cloud')}${w.shop}<span></span><i class="dot wait" ${part(5, 8)}></i><small ${part(2, 8)}>2</small><small ${part(9, 9)}>1</small></p>
${tree(w.login, 'claude', 'run', false, part(2, 4))}${tree(w.login, 'claude', 'wait', false, part(5, 8))}${tree(w.log, 'codex', 'run', true, part(2, 9))}
<p class="item">${glyph('compass')}${w.research}</p><p class="item">${glyph('hash')}${w.weekly}</p></div>
<div class="me"><i>L</i>Lin<span></span>${glyph('bar-chart')}</div></aside>`;
}

const ring = '<i class="ring"></i>';

function team(w) {
  const now = (verb, what, from, to) =>
    `<small class="shimmer" ${part(from, to)}>${verb} ${what}</small>`;
  const mate = (id, title, lines, signs) =>
    `<div class="mate">${agent(id)}<span class="txt"><b>${title}</b>${lines}</span>${signs}</div>`;
  const sign = (body, from, to, tone = '') => `<span class="sign${tone}" ${part(from, to)}>${body}</span>`;
  return `<div class="team" ${part(2, 9)}>${mate(
    'claude',
    w.login,
    `${now(w.read, 'src/login/form.tsx', 2, 2)}${now(w.edit, 'src/login/form.tsx', 3, 3)}${now(w.run, 'pnpm test login', 4, 4)}<small ${part(5, 8)}>${w.review} · ${w.changes}</small><small ${part(9, 9)}>${w.done}</small>`,
    `${sign(ring, 2, 4)}${sign(glyph('help'), 5, 8, ' wait')}${sign(glyph('check-circle'), 9, 9)}`,
  )}${mate(
    'codex',
    w.log,
    `${now(w.read, w.commits, 2, 3)}${now(w.edit, 'CHANGELOG.md', 4, 9)}`,
    sign(ring, 2, 9),
  )}</div>`;
}

function page(w) {
  const shot = (label, tone, note) =>
    `<div class="shot ${tone}"><p>${label}</p><div><i></i><i></i><b>${w.signin}</b><em>${note}</em></div></div>`;
  return `<div class="page"><h4>${w.report1}</h4><p class="pass">${glyph('check-circle')}${w.passed}</p><div class="shots">${shot(w.before, 'bad', w.dead)}${shot(w.after, 'good', w.works)}</div><h5>${w.cause}</h5><p>${w.result}</p><div class="shell"><p>$ <b>pnpm</b> test login</p><p>✓ login.safari.test.ts</p><p>Tests  18 passed (18)</p></div></div>`;
}

function question(w) {
  const option = ([label, note], i) =>
    `<p class="option"${i === 0 ? ' data-aim="merge"' : ''}><small>${i + 1}</small>${label}<small>${note}</small></p>`;
  return `<div class="question" ${part(5, 8)}><p class="asks">${glyph('help')}${w.answerMe}<span></span>${glyph('chevron-down')}</p><p class="what">${w.question}</p>${w.options.map(option).join('')}</div>`;
}

function chat(w) {
  return `<div class="pane chat"><header><b>Coordinator</b>${glyph('chevron-down')}</header>
<div class="talk"><p class="mine">${w.asked}</p><p class="say">${w.report}</p><p class="mine launch" ${part(1, 9)}>${w.ask}</p><div class="thought" ${part(1, 1)}><p class="thought-head"><b>${w.thoughtLabel}</b></p><p class="thought-body">${w.thoughtDetail}</p></div><p class="trace shimmer" ${part(1, 1)}>${w.dispatching}</p><p class="say" ${part(2, 9)}>${w.plan}</p>${team(w)}<p class="say" ${part(5, 9)}>${w.ready}</p><div class="made" data-aim="report" ${part(5, 9)}><div class="thumb">${page(w)}</div><small>${w.file}</small></div><p class="receipt" ${part(9, 9)}>${glyph('help')}<span>${w.question}</span><b>${w.options[0][0]}</b></p><p class="say" ${part(9, 9)}>${w.shipped}</p></div>${question(w)}</div>`;
}

function tasks(w) {
  const login = (state, tone, last) =>
    row(w, { title: w.login, id: 'claude', state: `${state} · #12`, tone, last });
  const moving = (state, tone, last, range) =>
    `<div ${range}>${row(w, { title: w.login, id: 'claude', state, tone, last })}</div>`;
  return `<aside class="tasks"><div class="bar"><span class="glass tabs"><b ${part(0, 6)}>${glyph('layers')}${w.tasks}</b><b class="idle" ${part(7, 8)}>${glyph('layers')}</b><b ${part(7, 8)}>${glyph('file')}${w.file}</b><b ${part(9, 9)}>${glyph('layers')}${w.tasks}</b>${glyph('plus')}</span><span class="glass">${glyph('maximize', 18)}${glyph('panel-right', 18)}</span></div>
<div class="list">${section(w.needs, count(1), moving(`${w.review} · #12 · ${w.changes}`, 'wait', true, part(5, 8)), part(5, 8))}
${section(
  w.progress,
  count(2, part(2, 4)) + count(1, part(5, 9)),
  `<div ${part(2, 3)}>${login(w.running, 'run', false)}</div>${moving(`${w.running} · #12 · ${w.changes}`, 'run', false, part(4, 4))}${row(w, { title: w.log, id: 'codex', state: `${w.running} · #13`, tone: 'run', last: true })}`,
  part(2, 9),
)}
${section(w.resolved, count(5), login(w.done, '', true), part(9, 9))}<div class="sec" ${part(0, 8)}><p>${glyph('chevron-right')}${w.resolved}${count(4)}</p></div></div><div class="opened" ${part(7, 8)}>${page(w)}</div></aside>`;
}

export function renderProduct(zh) {
  const w = words(zh);
  return `<div class="ui app" data-beat="${RESTING}">${sidebar(w)}<div class="main">${chat(w)}
<div class="composer">${glyph('plus-20', 20)}<span class="hint" ${part(1, 4)}>${w.placeholder}</span><span class="hint" ${part(5, 8)}>${w.reply}</span><span class="hint" ${part(9, 9)}>${w.placeholder}</span><span class="draft" data-text="${w.ask}" ${part(0, 0)}></span><span class="model" ${part(0, 4)}>${glyph('box')}Auto</span><span class="model" ${part(9, 9)}>${glyph('box')}Auto</span><i class="send" ${part(0, 0)}>${glyph('arrow-up')}</i><i class="send stop" ${part(1, 1)}></i><i class="send off" ${part(2, 4)}>${glyph('arrow-up')}</i><i class="send off" ${part(9, 9)}>${glyph('arrow-up')}</i><span class="answers" ${part(5, 8)}><span>${w.skip}<kbd>Esc</kbd></span><span class="go">${w.answer}<kbd>↵</kbd></span></span></div></div>${tasks(w)}
<svg class="pointer" viewBox="0 0 20 22"><path d="M3 2v15l4-3.500 2.600 6 2.700-1.200-2.600-5.800H15z" fill="#111" stroke="#fff" stroke-width="1.400" stroke-linejoin="round"/></svg></div>`;
}

const mark = (id, x, y, size) =>
  `<svg class="${id}" x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24"><use href="#a-${id}-acp"/></svg>`;
const picture = (name) =>
  `<div class="scene">${['light', 'dark']
    .map(
      (theme) =>
        `<img class="for-${theme}" src="/img/${name}-${theme}.webp" width="1440" height="960" alt="" loading="lazy" decoding="async">`,
    )
    .join('')}</div>`;

export function renderPartials() {
  return { parallel: picture('parallel'), routine: picture('routine'), machines: picture('machines') };
}
