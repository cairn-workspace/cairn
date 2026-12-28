const SENT = 1300;
const DONE = 1500;
const ORDER = [1, 6, 11, 4, 9, 15, 2, 12, 7, 0, 13, 5, 10, 3, 8, 14];
const EVERY = 340;
const TIDE = 3600;
export const CROWD = [4, 9, 6, 13, 8, 11, 5, 14, 10, 7];
export const KEPT = 3;

const busyFor = (id) => 4200 + ((id * 7) % 11) * 600;

export function dispatch(taskCount) {
  let jobs = [];
  let news = [];
  let count = 0;
  let turn = 0;
  let wait = EVERY;
  let clock = 0;
  const wanted = () => CROWD[Math.floor(clock / TIDE) % CROWD.length];
  const working = () => jobs.filter(({ phase }) => phase === 'sent' || phase === 'busy');
  const active = (desk) => working().some((job) => job.desk === desk);

  function remaining(job) {
    return busyFor(job.id) + (job.phase === 'sent' ? SENT : 0) - job.time;
  }

  function refresh() {
    if (news.length === KEPT && news.every((job) => job.phase !== 'idle')) return;
    news = news.filter((job) => job.phase !== 'idle');
    const available = working().filter((job) => !news.includes(job));
    available.sort((a, b) => remaining(b) - remaining(a));
    news.push(...available.slice(0, KEPT - news.length));
  }

  function add(desk, still) {
    const job = {
      id: count,
      desk,
      task: count % taskCount,
      phase: still ? 'busy' : 'sent',
      time: 0,
    };
    jobs = [...jobs.filter((other) => other.desk !== desk), job];
    if (still) job.time = busyFor(job.id) * (0.2 + (job.id % 3) * 0.25);
    count++;
    return job;
  }

  function send(desk, still = false) {
    if (active(desk)) return false;
    const job = add(desk, still);
    news = [...news.filter((old) => old.desk !== desk), job].slice(-KEPT);
    return true;
  }

  function step(dt, entry = 0) {
    clock += dt;
    wait += dt;
    // Scrolling advances the first three deliveries. The clock takes over on
    // arrival and keeps the illustration moving if a reader stops mid-stroke.
    function advance(job) {
      if (job.phase !== 'sent' || job.id >= KEPT) return;
      const travel = Math.max(0, (entry - job.id * 0.12) / (1 - job.id * 0.12));
      job.time = Math.max(job.time, SENT * travel);
    }
    for (const job of jobs) {
      advance(job);
      job.time += dt;
      const lasts = { sent: SENT, busy: busyFor(job.id), done: DONE }[job.phase];
      if (job.time < lasts) continue;
      job.phase = { sent: 'busy', busy: 'done', done: 'idle' }[job.phase];
      job.time = 0;
    }
    jobs = jobs.filter(({ phase }) => phase !== 'idle');
    if (wait < EVERY || working().length >= wanted()) return refresh();
    const line = [...ORDER.slice(turn), ...ORDER.slice(0, turn)];
    const desk = line.find((free) => !jobs.some((job) => job.desk === free));
    if (desk === undefined) return refresh();
    turn = (ORDER.indexOf(desk) + 1) % ORDER.length;
    advance(add(desk, false));
    wait = 0;
    refresh();
  }

  return {
    send,
    step,
    jobs: () => jobs,
    news: () => news,
    working: () => working().length,
    progress: (job) =>
      job.phase === 'done' ? 1 : job.phase === 'busy' ? job.time / busyFor(job.id) : 0,
    travel: (job) => Math.min(1, job.time / SENT),
  };
}
