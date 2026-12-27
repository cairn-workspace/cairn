const SENT = 1300;
const DONE = 1500;
const ORDER = [1, 6, 11, 4, 9, 15, 2, 12, 7, 0, 13, 5, 10, 3, 8, 14];
const EVERY = 340;
const NEWS = 2600;
const TIDE = 3600;
export const CROWD = [4, 9, 6, 13, 8, 11, 5, 14, 10, 7];
export const KEPT = 2;

const busyFor = (id) => 4200 + ((id * 7) % 11) * 320;

export function dispatch(taskCount) {
  let jobs = [];
  let news = [];
  let count = 0;
  let turn = 0;
  let wait = EVERY;
  let quiet = NEWS;
  let clock = 0;
  const wanted = () => CROWD[Math.floor(clock / TIDE) % CROWD.length];
  const working = () => jobs.filter(({ phase }) => phase === 'sent' || phase === 'busy');
  const active = (desk) => working().some((job) => job.desk === desk);

  function announce(job) {
    news = [...news, job].slice(-KEPT);
    quiet = 0;
  }

  function add(desk, still) {
    const job = { id: count, desk, task: count % taskCount, phase: still ? 'busy' : 'sent', time: 0 };
    jobs = [...jobs.filter((other) => other.desk !== desk), job];
    count++;
    return job;
  }

  function send(desk, still = false) {
    if (active(desk)) return false;
    announce(add(desk, still));
    return true;
  }

  function step(dt) {
    clock += dt;
    wait += dt;
    quiet += dt;
    for (const job of jobs) {
      job.time += dt;
      const lasts = { sent: SENT, busy: busyFor(job.id), done: DONE }[job.phase];
      if (job.time < lasts) continue;
      job.phase = { sent: 'busy', busy: 'done', done: 'idle' }[job.phase];
      job.time = 0;
    }
    jobs = jobs.filter(({ phase }) => phase !== 'idle');
    if (wait < EVERY || working().length >= wanted()) return;
    const line = [...ORDER.slice(turn), ...ORDER.slice(0, turn)];
    const desk = line.find((free) => !jobs.some((job) => job.desk === free));
    if (desk === undefined) return;
    turn = (ORDER.indexOf(desk) + 1) % ORDER.length;
    const job = add(desk, false);
    wait = 0;
    if (quiet >= NEWS) announce(job);
  }

  return {
    send,
    step,
    jobs: () => jobs,
    news: () => news,
    working: () => working().length,
    travel: (job) => Math.min(1, job.time / SENT),
  };
}
