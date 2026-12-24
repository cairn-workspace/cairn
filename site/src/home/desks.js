import { dispatch } from './dispatch.js';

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
const TONES = ['--sunset', '--sky', '--marigold', '--sea'];

const STILL = [0, 2, 5, 7, 8, 10, 13, 15, 6];

export function desks(office, say) {
  const tally = office.querySelector('.tally');
  const total = tally.querySelector('b');
  const notes = office.querySelector('.notes');
  const plane = office.querySelector('.courier');
  const boss = office.querySelector('.boss .monitor');
  const seats = [...office.querySelectorAll('#catalog > li')];
  const queue = dispatch(TASKS.length);
  const cards = new Map();
  const planes = new Map();

  function card(job) {
    const note = document.createElement('li');
    const text = document.createElement('div');
    const task = document.createElement('b');
    const who = document.createElement('small');
    const status = document.createElement('span');
    const state = document.createElement('em');
    status.append(document.createElement('i'), state);
    task.textContent = say(TASKS[job.task]);
    who.textContent = seats[job.desk].dataset.name;
    text.append(task, who);
    note.append(seats[job.desk].querySelector('.agent').cloneNode(true), text, status);
    return { note, state };
  }

  function fly(job) {
    let flying = planes.get(job.id);
    if (job.phase !== 'sent') {
      flying?.remove();
      planes.delete(job.id);
      return;
    }
    if (!flying) {
      flying = plane.cloneNode(true);
      flying.removeAttribute('hidden');
      planes.set(job.id, flying);
      office.append(flying);
    }
    const room = office.getBoundingClientRect();
    const from = boss.getBoundingClientRect();
    const to = seats[job.desk].querySelector('.monitor').getBoundingClientRect();
    const p = queue.travel(job);
    const eased = p * p * (3 - 2 * p);
    const x = from.left + from.width / 2 + (to.left + to.width / 2 - from.left - from.width / 2) * eased;
    const y = from.top + (to.top - from.top) * eased - Math.sin(p * Math.PI) * 70;
    const snap = (n) => Math.round(n / 4) * 4;
    flying.style.translate = `${snap(x - room.left - 24)}px ${snap(y - room.top)}px`;
  }

  function render() {
    const jobs = queue.jobs();
    const news = queue.news();
    for (const [id, flying] of planes) {
      if (jobs.some((job) => job.id === id)) continue;
      flying.remove();
      planes.delete(id);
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
        note.style.setProperty('--tone', `var(${TONES[job.id % TONES.length]})`);
        state.textContent = say(STATES[phase]);
      }
    }
    jobs.forEach(fly);
    const working = String(queue.working());
    if (total.textContent !== working) total.textContent = working;
    tally.classList.toggle('on', jobs.length > 0);
    seats.forEach((seat, desk) => {
      const job = jobs.findLast((entry) => entry.desk === desk);
      const phase = job?.phase ?? 'idle';
      if (seat.className === phase) return;
      seat.className = phase;
      if (job) seat.style.setProperty('--tone', `var(${TONES[job.id % TONES.length]})`);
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
    listen(isStill) {
      seats.forEach((seat, desk) => {
        seat.querySelector('button').onclick = () => {
          if (queue.send(desk, isStill())) render();
        };
      });
    },
  };
}
