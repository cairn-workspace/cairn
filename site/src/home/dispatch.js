const SENT = 1300;
const DONE = 1500;
const EVERY = 340;
const TIDE = 3600;
export const CROWD = [4, 9, 6, 13, 8, 11, 5, 14, 10, 7];
export const KEPT = 3;

const SIGN_UP = 0;
const TESTS = 2;
// Each row has four or eight columns. Pair adjacent icons within the same row.
const neighbour = (desk) => (desk % 2 === 0 ? desk + 1 : desk - 1);
const HELP_TIME = 1800;
const busyFor = (job) => (job.worker == null ? 4200 + ((job.id * 7) % 11) * 600 : HELP_TIME);

export function dispatch(taskCount, deskCount) {
  // Spread successive deliveries across the grid instead of filling one row at a time.
  const order = [0, 2].filter((desk) => desk < deskCount);
  const offsets = [1, 4, 2, 0, 3];
  for (const start of offsets) {
    for (let desk = start; desk < deskCount; desk += offsets.length) {
      if (!order.includes(desk)) order.push(desk);
    }
  }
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
    return busyFor(job) + (job.phase === 'sent' ? SENT : 0) - job.time;
  }

  function refresh() {
    if (news.length === KEPT && news.every((job) => job.phase !== 'idle')) return;
    news = news.filter((job) => job.phase !== 'idle');
    const available = working().filter((job) => !news.includes(job));
    available.sort((a, b) => remaining(b) - remaining(a));
    news.push(...available.slice(0, KEPT - news.length));
  }

  function add(desk, still, worker) {
    const job = {
      id: count,
      desk,
      task: worker ? TESTS : count % taskCount,
      worker: worker?.id,
      phase: still ? 'busy' : 'sent',
      time: 0,
    };
    jobs = [...jobs.filter((other) => other.desk !== desk), job];
    if (still) job.time = busyFor(job) * (0.2 + (job.id % 3) * 0.25);
    count++;
    return job;
  }

  function send(desk, still = false) {
    if (desk < 0 || desk >= deskCount || active(desk)) return false;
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
      if (job.worker != null || job.phase !== 'sent' || job.id >= KEPT) return;
      const travel = Math.max(0, (entry - job.id * 0.12) / (1 - job.id * 0.12));
      job.time = Math.max(job.time, SENT * travel);
    }
    for (const job of jobs) {
      advance(job);
      job.time += dt;
      const lasts = { sent: SENT, busy: busyFor(job), done: DONE }[job.phase];
      if (job.time < lasts) continue;
      job.phase = { sent: 'busy', busy: 'done', done: 'idle' }[job.phase];
      job.time = 0;
    }
    jobs = jobs.filter(({ phase }) => phase !== 'idle');
    if (wait < EVERY || working().length >= wanted()) return refresh();
    // Leave the third visible row free for the first handoff during scroll-in.
    if (entry > 0 && count === 2 && jobs[0]?.phase === 'sent') return refresh();
    // A worker fixing sign-up can ask its neighbour to run tests. Only draw
    // that handoff if both seats are available for the whole delivery.
    const worker = jobs.find(
      (job) =>
        (count > 1 || deskCount === 2) &&
        job.task === SIGN_UP &&
        job.phase === 'busy' &&
        remaining(job) > SENT + HELP_TIME &&
        taskCount > TESTS &&
        neighbour(job.desk) < deskCount &&
        !jobs.some((other) => other.desk === neighbour(job.desk)),
    );
    if (worker) {
      add(neighbour(worker.desk), false, worker);
      wait = 0;
      return refresh();
    }
    const line = [...order.slice(turn), ...order.slice(0, turn)];
    const desk = line.find((free) => !jobs.some((job) => job.desk === free));
    if (desk === undefined) return refresh();
    turn = (order.indexOf(desk) + 1) % order.length;
    advance(add(desk, false));
    wait = 0;
    refresh();
  }

  return {
    send,
    still() {
      if (jobs.length) return;
      const worker = deskCount ? add(0, true) : null;
      if (deskCount > 2) add(2, true);
      if (deskCount > 1) add(1, true, taskCount > TESTS ? worker : null);
      news = [...jobs];
      for (const desk of order) {
        if (jobs.length >= 9) break;
        if (!active(desk)) add(desk, true);
      }
    },
    step,
    jobs: () => jobs,
    news: () => news,
    featured: (job) => news.includes(job),
    working: () => working().length,
    progress: (job) =>
      job.phase === 'done' ? 1 : job.phase === 'busy' ? job.time / busyFor(job) : 0,
    travel: (job) => Math.min(1, job.time / SENT),
  };
}
