import { dispatch } from './dispatch.js';
import { errand } from './errand.js';

const TASKS = [
  ['Fix sign-in', '修登录问题'],
  ['Update docs', '更新使用文档'],
  ['Run the tests', '跑一遍测试'],
  ['Check updates', '检查依赖更新'],
  ['Sort error logs', '整理错误日志'],
  ['Test the API', '给接口补测试'],
  ['Speed up search', '让搜索更快'],
  ['Translate site', '翻译网站文案'],
  ['Review a PR', '看一个合并请求'],
  ['Prune branches', '清理旧分支'],
  ['Draft notes', '起草更新说明'],
  ['Export orders', '导出订单表'],
];
const STATES = {
  sent: ['Sending', '派发中'],
  busy: ['Working', '进行中'],
  done: ['Ready', '完成'],
};
const FADE = 450;
const SVG = 'http://www.w3.org/2000/svg';
const STILL = [0, 2, 5, 7, 8, 10, 13, 15, 6];

export function desks(office, say) {
  const tally = office.querySelector('.tally');
  const total = tally.querySelector('b');
  const notes = office.querySelector('.notes');
  const sheet = office.querySelector('.errands');
  const boss = office.querySelector('.boss .monitor');
  const seats = [...office.querySelectorAll('#catalog > li')];
  const queue = dispatch(TASKS.length);
  const rows = new Map();
  const errands = new Map();

  function row(job) {
    const seat = seats[job.desk];
    const note = document.createElement('li');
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
    who.textContent = seat.dataset.name;
    task.textContent = say(TASKS[job.task]);
    track.append(line);
    note.append(
      seat.querySelector('.agent').cloneNode(true),
      who,
      task,
      track,
      state,
      seat.querySelector('.tick').cloneNode(true),
    );
    return { note, state, stroke };
  }

  function draw(job) {
    const room = office.getBoundingClientRect();
    const start = boss.getBoundingClientRect();
    const end = seats[job.desk].querySelector('.monitor').getBoundingClientRect();
    const first = seats[0].getBoundingClientRect();
    const cell = seats[job.desk].getBoundingClientRect();
    let gutter;
    if (cell.top > first.top + 1) {
      const previous = seats[job.desk - 1].getBoundingClientRect();
      const side =
        previous.top === cell.top
          ? previous.right
          : seats[job.desk + 1].getBoundingClientRect().left;
      const edge = previous.top === cell.top ? cell.left : cell.right;
      gutter = { x: (side + edge) / 2 - room.left, top: first.top - room.top };
    }
    const { line, head } = errand(
      { x: start.left + start.width / 2 - room.left, y: start.bottom - room.top },
      { x: end.left + end.width / 2 - room.left, y: end.top - room.top - 5 },
      job.id,
      gutter,
    );
    const drawing = document.createElementNS(SVG, 'g');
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
    const fade = job.phase === 'sent' ? 1 : job.phase === 'busy' ? 1 - job.time / FADE : 0;
    if (fade <= 0 || (p === 1 && !errands.has(job.id))) {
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

  function render() {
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
        let slot = 1;
        while (used.has(String(slot))) slot++;
        entry.note.style.gridRow = String(slot);
        rows.set(job.id, entry);
        notes.append(entry.note);
      }
      const { note, state, stroke } = rows.get(job.id);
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
      if (seat.className !== phase) seat.className = phase;
    });
  }

  const layout = new ResizeObserver(() => {
    for (const drawing of errands.values()) drawing.remove();
    errands.clear();
    if (queue.jobs().length) render();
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
      if (!queue.jobs().length) for (const desk of STILL) queue.send(desk, true);
      render();
    },
  };
}
