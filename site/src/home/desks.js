import { dispatch } from './dispatch.js';
import { columnGap, errand } from './errand.js';

const TASKS = [
  ['Fix sign-up', '修复注册按钮'],
  ['Draft release notes', '起草发布说明'],
  ['Test on mobile', '验证手机注册'],
  ['Review the banner', '检查横幅布局'],
  ['Sort error logs', '整理错误日志'],
  ['Test the API', '给接口补测试'],
  ['Test on tablets', '验证平板布局'],
  ['Review feedback', '整理用户反馈'],
  ['Review changes', '审阅代码改动'],
  ['Test Safari', '检查 Safari 兼容性'],
  ['Compare versions', '对比改版前后数据'],
  ['Check recovery', '复查注册量'],
];
const STATES = {
  sent: ['Sending', '派发中'],
  busy: ['Working', '进行中'],
  done: ['Ready', '完成'],
};
const FADE = 450;
const SVG = 'http://www.w3.org/2000/svg';

export function desks(office, say) {
  const tally = office.querySelector('.tally');
  const total = tally.querySelector('b');
  const notes = office.querySelector('.notes');
  const sheet = office.querySelector('.errands');
  const boss = office.querySelector('.boss .monitor');
  const seats = [...office.querySelectorAll('#catalog > li')];
  const meters = seats.map((seat) => seat.querySelector('.work-line'));
  const queue = dispatch(TASKS.length, seats.length);
  const rows = new Map();
  const errands = new Map();

  function row(job) {
    const seat = seats[job.desk];
    const note = document.createElement('li');
    const connector = document.createElementNS(SVG, 'svg');
    connector.setAttribute('class', 'branch');
    connector.setAttribute('aria-hidden', 'true');
    connector.setAttribute('viewBox', '0 0 100 60');
    connector.setAttribute('preserveAspectRatio', 'none');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('pathLength', '1');
    connector.append(path);
    const task = document.createElement('b');
    const who = document.createElement('small');
    const state = document.createElement('em');
    const track = document.createElement('span');
    track.className = 'track';
    const line = document.createElementNS(SVG, 'svg');
    const stroke = document.createElementNS(SVG, 'path');
    line.setAttribute('viewBox', '0 0 200 9');
    line.setAttribute('preserveAspectRatio', 'none');
    line.setAttribute('aria-hidden', 'true');
    line.setAttribute('class', 'trail');
    stroke.setAttribute('d', job.desk % 2 ? 'M2 6Q56 1 117 4T198 3' : 'M2 5Q70 7 140 3T198 5');
    stroke.setAttribute('pathLength', '1');
    line.append(stroke.cloneNode(), stroke);
    who.textContent = seat.dataset.name + (job.worker == null ? ' · Worker' : ' · Helper');
    task.textContent = say(TASKS[job.task]);
    track.append(line);
    note.append(
      connector,
      seat.querySelector('.agent').cloneNode(true),
      who,
      task,
      track,
      state,
      seat.querySelector('.tick').cloneNode(true),
    );
    return { note, state, stroke, path };
  }

  function draw(job) {
    const room = office.getBoundingClientRect();
    const worker = queue.jobs().find((entry) => entry.id === job.worker);
    const start = (
      worker ? seats[worker.desk].querySelector('.agent-icon') : boss
    ).getBoundingClientRect();
    const end = seats[job.desk].querySelector('.agent-icon').getBoundingClientRect();
    const first = seats[0].getBoundingClientRect();
    const cell = seats[job.desk].getBoundingClientRect();
    let gutter;
    if (!worker && cell.top > first.top + 1) {
      const second = seats[1].getBoundingClientRect();
      const columns = Math.round((room.width - first.width) / (second.left - first.left)) + 1;
      gutter = {
        x: columnGap(first, second, end.left + end.width / 2, columns) - room.left,
        top: first.top - room.top,
      };
    }
    const { line, head } = errand(
      {
        x: start.left + start.width / 2 - room.left,
        y: (worker ? start.top - 5 : start.bottom) - room.top,
      },
      { x: end.left + end.width / 2 - room.left, y: end.top - room.top - 5 },
      job.id,
      gutter,
      Boolean(worker),
    );
    const drawing = document.createElementNS(SVG, 'g');
    if (worker) drawing.classList.add('handoff');
    for (const d of [line, head]) {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      path.setAttribute('pathLength', '1');
      drawing.append(path);
    }
    sheet.append(drawing);
    return drawing;
  }

  function send(job) {
    const p = job.phase === 'sent' ? queue.travel(job) : 1;
    const fade =
      job.phase === 'sent'
        ? 1
        : job.phase === 'busy'
          ? Math.max(job.worker == null ? 0 : 0.65, 1 - job.time / FADE)
          : 0;
    if (fade <= 0 || (p === 1 && job.worker == null && !errands.has(job.id))) {
      errands.get(job.id)?.remove();
      errands.delete(job.id);
      return;
    }
    if (!errands.has(job.id)) errands.set(job.id, draw(job));
    const drawing = errands.get(job.id);
    const [line, head] = drawing.children;
    const reach = Math.min(1, p / 0.85);
    line.style.strokeDashoffset = 1.05 * (1 - reach * reach * (3 - 2 * reach));
    head.style.strokeDashoffset = 1.05 * (1 - Math.max(0, (p - 0.85) / 0.15));
    drawing.style.opacity = fade;
  }

  const peek = document.createElement('aside');
  peek.className = 'peek';
  peek.hidden = true;
  peek.setAttribute('aria-live', 'polite');
  const name = document.createElement('strong');
  const stateLine = document.createElement('span');
  const visit = document.createElement('a');
  visit.target = '_blank';
  visit.rel = 'noopener';
  visit.textContent = say(['Visit site ↗', '访问官网 ↗']);
  peek.append(name, stateLine, visit);
  office.append(peek);
  let selected = -1;
  let picked;
  let pickedJob;
  let tapped = false;

  function updatePeek() {
    if (selected < 0) return;
    const job = queue.jobs().find((j) => j.desk === selected);
    if (!picked || pickedJob !== job) {
      picked?.remove();
      pickedJob = job;
      picked = draw(job ?? { desk: selected, id: selected + 1 });
      picked.classList.add('picked');
    }
    const text = job
      ? (job.worker == null ? 'Worker' : 'Helper') +
        ' · ' +
        say(TASKS[job.task]) +
        ' · ' +
        say(STATES[job.phase])
      : say(['Available', '当前空闲']);
    if (stateLine.textContent !== text) stateLine.textContent = text;
  }

  function select(i, force = false) {
    if (!force && i === selected) return;
    seats[selected]?.classList.remove('watching');
    selected = i;
    picked?.remove();
    picked = undefined;
    peek.hidden = i < 0;
    office.classList.toggle('exploring', i >= 0);
    if (i < 0) {
      tapped = false;
      return;
    }
    const seat = seats[i];
    seat.classList.add('watching');
    name.textContent = seat.dataset.name;
    visit.href = seat.querySelector('a').href;
    visit.setAttribute('aria-label', seat.dataset.name + ' · ' + visit.textContent);
    updatePeek();
    const area = office.getBoundingClientRect();
    const box = seat.getBoundingClientRect();
    const right = box.left - area.left + box.width / 2;
    const desk = office.querySelector('.desk').getBoundingClientRect();
    const bubble = tapped || desk.bottom < 150;
    peek.classList.toggle('touch', bubble);
    visit.hidden = !tapped;
    if (bubble) {
      peek.style.left =
        Math.max(0, Math.min(right - peek.offsetWidth / 2, area.width - peek.offsetWidth)) + 'px';
      peek.style.top =
        (box.bottom + peek.offsetHeight + 10 < innerHeight
          ? box.bottom - area.top + 5
          : box.top - area.top - peek.offsetHeight - 5) + 'px';
    } else {
      peek.style.left = desk.left - area.left + 'px';
      peek.style.top = desk.top - area.top + (desk.height - peek.offsetHeight) / 2 + 'px';
    }
  }
  seats.forEach((seat, i) => {
    const link = seat.querySelector('a');
    seat.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'mouse') {
        tapped = false;
        select(i);
      }
    });
    link.addEventListener('focus', () => {
      if (!tapped && link.matches(':focus-visible')) select(i);
    });
    link.addEventListener('pointerdown', (e) => {
      tapped = e.pointerType === 'touch' || e.pointerType === 'pen';
    });
    link.addEventListener('click', (e) => {
      if (tapped && e.detail && selected !== i) {
        e.preventDefault();
        select(i);
      }
    });
    seat.addEventListener('pointerleave', (e) => {
      if (
        e.pointerType === 'mouse' &&
        !peek.contains(e.relatedTarget) &&
        !seat.matches(':focus-within')
      )
        select(-1);
    });
  });
  peek.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && !seats[selected]?.contains(e.relatedTarget)) select(-1);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#catalog a,.peek')) select(-1);
  });
  document.addEventListener('focusin', (e) => {
    if (!e.target.closest('#catalog a,.peek')) select(-1);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') select(-1);
  });

  function render() {
    updatePeek();
    const jobs = queue.jobs();
    const news = queue.news();
    for (const [id, drawing] of errands) {
      if (jobs.some((job) => job.id === id)) continue;
      drawing.remove();
      errands.delete(id);
    }
    for (const [id, { note }] of rows) {
      if (news.some((job) => job.id === id)) continue;
      note.remove();
      rows.delete(id);
    }
    if (news.length) notes.querySelector('.tip')?.remove();
    for (const job of news) {
      if (!rows.has(job.id)) {
        const entry = row(job);
        const used = new Set([...rows.values()].map(({ note }) => note.style.gridRow));
        let slot = job.id === 1 ? 3 : 1;
        while (used.has(String(slot))) slot++;
        entry.note.style.gridRow = String(slot);
        const source = rows.get(job.worker);
        const origin = source ? Number(source.note.style.gridRow) : 2;
        const y = 30 + (origin - slot) * 60;
        entry.path.setAttribute('d', source
          ? `M99 ${y} C55 ${y} 60 30 99 30`
          : `M1 ${y} C43 ${y - 4} 52 33 99 30`);
        if (job.worker != null && !source) entry.path.remove();
        rows.set(job.id, entry);
        notes.append(entry.note);
      }
      const { note, state, stroke, path } = rows.get(job.id);
      path.style.strokeDashoffset = job.phase === 'sent' ? 1 - queue.travel(job) : 0;
      if (note.className !== job.phase) {
        note.className = job.phase;
        state.textContent = say(STATES[job.phase]);
      }
      const progress = queue.progress(job);
      stroke.style.strokeDashoffset = 1 - progress;
    }
    jobs.forEach(send);
    const working = String(queue.working());
    if (total.textContent !== working) {
      total.textContent = working;
      tally.querySelector('[lang=en]').textContent =
        working === '1' ? 'agent working' : 'agents working in total';
    }
    tally.classList.toggle('on', jobs.length > 0);
    seats.forEach((seat, desk) => {
      const job = jobs.findLast((entry) => entry.desk === desk);
      const phase = job?.phase ?? 'idle';
      if (job) meters[desk].style.strokeDashoffset = 1 - queue.progress(job);
      const classes = phase + (job && queue.featured(job) ? ' featured' : '') + (selected === desk ? ' watching' : '');
      if (seat.className !== classes) seat.className = classes;
    });
  }

  const layout = new ResizeObserver(() => {
    for (const drawing of errands.values()) drawing.remove();
    errands.clear();
    if (queue.jobs().length) render();
    if (selected >= 0) select(selected, true);
  });
  layout.observe(office);
  layout.observe(boss);

  let opening = 0;
  return {
    started: () => queue.jobs().length > 0,
    step(dt, entry) {
      opening = Math.max(opening, Math.min(entry, opening + dt / 950));
      queue.step(dt, opening);
      render();
    },
    still() {
      queue.still();
      render();
    },
  };
}
