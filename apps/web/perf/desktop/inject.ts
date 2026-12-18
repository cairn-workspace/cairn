import { mockLive, type Row, TASK, THREAD, taskEntry } from '../../e2e/chief-home-mock';
import longReply from '../fixtures/long-reply.json';
import steerChips from '../fixtures/steer-chips.json';
import steerMidturn from '../fixtures/steer-midturn.json';
import taskChips from '../fixtures/task-chips.json';
import thinkReply from '../fixtures/think-reply.json';
import toolsHeavy from '../fixtures/tools-heavy.json';

interface Fixture {
  history: Row[];
  timeline: { t: number; ev: { type: string; [key: string]: unknown } }[];
  todos: { id: string; title: string; seqNum: number }[];
}

declare global {
  interface Window {
    __PERF_MODE: 'settled' | 'waiting' | 'streaming';
  }
}

const fixtures = [longReply, taskChips, steerChips, steerMidturn, thinkReply, toolsHeavy] as unknown as Fixture[];
const HISTORY_ROWS = 400;
const PAGE_SIZE = 100;

const pool = fixtures.flatMap((fixture) => [
  ...fixture.history,
  ...fixture.timeline.flatMap((e) => (e.ev.type === 'message' ? [e.ev.message as Row] : [])),
]);
const rows: Row[] = Array.from({ length: HISTORY_ROWS }, (_, i) => ({
  ...pool[i % pool.length]!,
  id: `big-${String(i).padStart(5, '0')}`,
  createdAt: 1_800_000_000_000 + i * 20_000,
}));
const todos = fixtures
  .flatMap((fixture) => fixture.todos)
  .map((t) => taskEntry({ id: t.id, title: t.title, seqNum: t.seqNum, phase: 'done', phaseAt: 1 }));

const state = { running: false };

type Handler = (route: FakeRoute) => Promise<void> | void;
interface FakeRoute {
  request(): { url(): string; method(): string; postDataJSON(): unknown };
  fulfill(init: { status?: number; contentType?: string; body: string }): Promise<void>;
}

let handler: Handler | null = null;
const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (handler === null || !url.pathname.startsWith('/api/')) return nativeFetch(input, init);
  return request.text().then(
    (text) =>
      new Promise<Response>((resolve) => {
        const route: FakeRoute = {
          request: () => ({ url: () => request.url, method: () => request.method, postDataJSON: () => (text === '' ? null : JSON.parse(text)) }),
          fulfill: async ({ status = 200, contentType = 'application/json', body }) => {
            resolve(new Response(body, { status, headers: { 'content-type': contentType } }));
          },
        };
        void handler?.(route);
      }),
  );
};

const fakePage = {
  addInitScript: (fn: (arg?: unknown) => void, arg?: unknown) => {
    fn(arg);
    return Promise.resolve();
  },
  route: (_pattern: string, fn: Handler) => {
    handler = fn;
    return Promise.resolve();
  },
};

const STREAM_URL = `/api/conversations/${THREAD.id}/stream`;
const emit = (events: unknown[]) => {
  for (const ev of events as { type: string; message?: Row }[]) if (ev.type === 'message' && ev.message !== undefined && !rows.some((row) => row.id === ev.message?.id)) rows.push(ev.message);
  const stream = window.__es.find((es) => es.url.includes(STREAM_URL));
  for (const ev of events) stream?.emit(ev);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function stream(): Promise<void> {
  for (let loop = 0; ; loop++) {
    const timeline = thinkReply.timeline as unknown as Fixture['timeline'];
    const t0 = performance.now();
    for (const { t, ev } of timeline) {
      if (ev.type === 'message' && (ev.message as Row).role === 'user') {
        emit([{ type: 'message', message: { ...(ev.message as Row), id: `u-L${loop}`, createdAt: Date.now() }, clientMessageId: `u-L${loop}` }]);
        continue;
      }
      if (ev.type === 'message') continue;
      const wait = t0 + t - performance.now();
      if (wait > 0) await sleep(wait);
      emit([ev.type === 'step' ? { ...ev, step: { ...(ev.step as object), id: `step-L${loop}` } } : ev]);
    }
    emit([{ type: 'step', step: { id: `step-L${loop}`, status: 'done' } }]);
    state.running = false;
    await sleep(1500);
    state.running = true;
  }
}

async function boot(): Promise<void> {
  history.replaceState(null, '', `/app?chief=${THREAD.id}`);
  await mockLive(
    fakePage as never,
    { threads: [THREAD], messages: [], todos: [TASK, ...todos], tasks: todos },
    (path, route, json) => {
      if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
        return json([{ ...THREAD, activeRun: state.running ? { phase: 'chief' } : null }]);
      if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'GET') return undefined;
      const before = new URL(route.request().url()).searchParams.get('before');
      const end = before === null ? rows.length : rows.findIndex((row) => row.id === before);
      const start = Math.max(0, end - PAGE_SIZE);
      return json({ messages: rows.slice(start, end), nextCursor: start > 0 ? (rows[start]?.id ?? null) : null });
    },
  );
  if (window.__PERF_MODE === 'settled') return;
  state.running = true;
  await sleep(4000);
  if (window.__PERF_MODE === 'waiting') {
    const userRow = (thinkReply.timeline as unknown as Fixture['timeline']).find((e) => e.ev.type === 'message')!.ev.message as Row;
    emit([{ type: 'message', message: { ...userRow, id: 'u-wait', createdAt: Date.now() }, clientMessageId: 'u-wait' }, { type: 'step', step: { id: 'step-wait', status: 'claimed' } }, { type: 'activity', activity: { stepId: 'step-wait', phase: 'thinking', at: Date.now() } }]);
    return;
  }
  void stream();
}

void boot();
