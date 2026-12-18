import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { mockLive, type Row, TASK, THREAD, taskEntry } from '../e2e/chief-home-mock';

export interface TimelineEvent {
  t: number;
  ev: { type: string; [key: string]: unknown };
}
export interface Fixture {
  id: string;
  note: string;
  durationMs: number;
  history: Row[];
  timeline: TimelineEvent[];
  todos: { id: string; title: string; seqNum: number }[];
}
export interface HistoryFixture {
  rows: Row[];
  todos: Fixture['todos'];
}

const FIXTURE_IDS = ['long-reply', 'task-chips', 'steer-chips', 'steer-midturn', 'think-reply', 'tools-heavy'];

export function longHistory(total: number): HistoryFixture {
  const fixtures = FIXTURE_IDS.map((id) => loadFixture<Fixture>(id));
  const pool = fixtures.flatMap((fixture) => [
    ...fixture.history,
    ...fixture.timeline.flatMap((e) => (e.ev.type === 'message' ? [e.ev.message as Row] : [])),
  ]);
  const rows = Array.from({ length: total }, (_, i) => ({
    ...pool[i % pool.length]!,
    id: `big-${String(i).padStart(5, '0')}`,
    createdAt: 1_800_000_000_000 + i * 20_000,
  }));
  return { rows, todos: fixtures.flatMap((fixture) => fixture.todos) };
}

function startAtSend(fixture: Fixture): Fixture {
  if (fixture.timeline.some((e) => isUserMessage(e))) return fixture;
  const at = fixture.history.findLastIndex((row) => row.role === 'user');
  return at < 0 ? fixture : { ...fixture, history: fixture.history.slice(0, at) };
}

export const isUserMessage = (e: TimelineEvent) => e.ev.type === 'message' && (e.ev.message as Row).role === 'user';

export function loadFixture<T = Fixture>(name: string): T {
  const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', `${name}.json`), 'utf8')) as Fixture;
  return ('timeline' in fixture ? startAtSend(fixture) : fixture) as T;
}

const STREAM_URL = `/api/conversations/${THREAD.id}/stream`;
const PAGE_SIZE = 100;

export const emit = (page: Page, events: unknown[]) =>
  page.evaluate(
    ([url, list]) => {
      const stream = window.__es.find((es) => es.url.includes(url as string));
      for (const ev of list as unknown[]) stream?.emit(ev);
    },
    [STREAM_URL, events] as const,
  );

export interface Chat {
  rows: Row[];
  running: boolean;
  sent: { userRowId: string; clientMessageId: string } | null;
}

export async function openChat(
  page: Page,
  options: { rows: Row[]; todos: Fixture['todos']; firstUserRow?: Row; emptyThread?: boolean },
): Promise<Chat> {
  const chat: Chat = { rows: [...options.rows], running: false, sent: null };
  const todos = options.todos.map((t) =>
    taskEntry({ id: t.id, title: t.title, seqNum: t.seqNum, phase: 'done', phaseAt: 1 }),
  );
  await mockLive(page, { threads: options.emptyThread ? [] : [THREAD], messages: [], todos: [TASK, ...todos], tasks: todos }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json(options.emptyThread && chat.rows.length === 0 && chat.sent === null ? [] : [{ ...THREAD, activeRun: chat.running ? { phase: 'chief' } : null }]);
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      return landSend(page, chat, options.firstUserRow, sent, json, true);
    }
    if (path !== `/api/conversations/${THREAD.id}/messages`) return undefined;
    if (route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId: string };
      return landSend(page, chat, options.firstUserRow, sent, json, false);
    }
    const before = new URL(route.request().url()).searchParams.get('before');
    const end = before === null ? chat.rows.length : chat.rows.findIndex((row) => row.id === before);
    const start = Math.max(0, end - PAGE_SIZE);
    return json({ messages: chat.rows.slice(start, end), nextCursor: start > 0 ? (chat.rows[start]?.id ?? null) : null });
  });
  return chat;
}

function landSend(
  page: Page,
  chat: Chat,
  first: Row | undefined,
  sent: { content: string; clientMessageId?: string },
  json: (body: unknown, status?: number) => Promise<void>,
  createsThread: boolean,
): Promise<void> {
  const base: Row = first ?? { id: `s-${chat.rows.length}`, role: 'user', content: sent.content, createdAt: (chat.rows.at(-1)?.createdAt ?? Date.now()) + 1000 };
  const clientMessageId = sent.clientMessageId ?? base.id;
  const message = { ...base, clientMessageId } as Row;
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      chat.rows.push(message);
      chat.running = true;
      chat.sent = { userRowId: message.id, clientMessageId };
      emit(page, [{ type: 'message', message, clientMessageId }]).catch(() => undefined);
    }, 100);
    setTimeout(() => {
      void json(createsThread ? { thread: THREAD, message } : { thread: THREAD, message }, 201).then(resolve);
    }, 300);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function playTimeline(page: Page, chat: Chat, timeline: TimelineEvent[], options: { skipUntilSend: boolean }): Promise<void> {
  const events = options.skipUntilSend ? timeline.filter((e, i) => !(i === timeline.findIndex(isUserMessage) && isUserMessage(e))) : timeline;
  const finalReplyIndex = events.findLastIndex((e) => e.ev.type === 'message' && (e.ev.message as Row).role === 'assistant');
  const t0 = performance.now();
  let i = 0;
  while (i < events.length) {
    const t = events[i]!.t;
    const batch: unknown[] = [];
    while (i < events.length && events[i]!.t - t < 8) {
      let ev = events[i]!.ev;
      if (ev.type === 'message') {
        const row = ev.message as Row;
        if (!chat.rows.some((r) => r.id === row.id)) chat.rows.push(row);
        if (i === finalReplyIndex) {
          chat.running = false;
          ev = { ...ev, runSettled: true };
        }
      }
      if (ev.type === 'step') {
        const status = (ev.step as { status: string }).status;
        chat.running = status === 'claimed' || status === 'running';
      }
      batch.push(ev);
      i++;
    }
    const wait = t0 + t - performance.now();
    if (wait > 0) await sleep(wait);
    await emit(page, batch);
  }
}
