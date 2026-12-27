import { dispatch } from './dispatch.js';
import { errand } from './errand.js';

const TASKS = [
  ['Fix sign-in', '修登录问题'],
  ['Update the docs', '更新使用文档'],
  ['Run the tests', '跑一遍测试'],
  ['Check for updates', '检查依赖更新'],
  ['Sort the error log', '整理错误日志'],
  ['Test the API', '给接口补测试'],
  ['Speed up search', '让搜索更快'],
  ['Translate the site', '翻译网站文案'],
  ['Review a pull request', '看一个合并请求'],
  ['Clean up old branches', '清理旧分支'],
  ['Draft release notes', '起草更新说明'],
  ['Export the orders', '导出订单表'],
];
const STATES = {
  sent: ['Sending', '派出'],
  busy: ['Working', '在做'],
  done: ['Review', '等你看'],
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
  const cards = new Map();
  const errands = new Map();

  function card(job) {
    const note = document.createElement('li');
    const text = document.createElement('div');
    const task = document.createElement('b');
    const who = document.createElement('small');
    const status = document.createElement('span');
    const state = document.createElement('em');
    status.append(
      document.createElement('i'),
      seats[job.desk].querySelector('.tick').cloneNode(true),
      state,
    );
    task.textContent = say(TASKS[job.task]);
    who.textContent = seats[job.desk].dataset.name;
    text.append(task, who);
    note.append(seats[job.desk].querySelector('.agent').cloneNode(true), text, status);
    return { note, state };
  }

  function draw(job) {
    const room = office.getBoundingClientRect();
    const start = boss.getBoundingClientRect();
    const end = seats[job.desk].querySelector('.monitor').getBoundingClientRect();
    const { line, head } = errand(
      { x: start.left + start.width / 2 - room.left, y: start.bottom - room.top },
      { x: end.left + end.width / 2 - room.left, y: end.top - room.top - 5 },
      job.id,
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
    for (const [id, { note }] of cards) {
      if (news.some((job) => job.id === id)) continue;
      note.remove();
      cards.delete(id);
    }
    if (news.length) notes.querySelector('.tip')?.remove();
    for (const job of news) {
      if (!cards.has(job.id)) {
        cards.set(job.id, card(job));
        notes.append(cards.get(job.id).note);
      }
      const { note, state } = cards.get(job.id);
      const phase = job.phase === 'idle' ? 'done' : job.phase;
      if (note.className !== phase) {
        note.className = phase;
        state.textContent = say(STATES[phase]);
      }
    }
    jobs.forEach(send);
    const working = String(queue.working());
    if (total.textContent !== working) total.textContent = working;
    tally.classList.toggle('on', jobs.length > 0);
    seats.forEach((seat, desk) => {
      const job = jobs.findLast((entry) => entry.desk === desk);
      const phase = job?.phase ?? 'idle';
      if (seat.className !== phase) seat.className = phase;
    });
  }

  return {
    step(dt) {
      queue.step(dt);
      render();
    },
    still() {
      if (!queue.jobs().length) for (const desk of STILL) queue.send(desk, true);
      render();
    },
  };
}
