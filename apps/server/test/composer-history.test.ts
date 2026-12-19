import { COMPOSER_HISTORY_LIMIT } from '@cairn/shared';
import { afterEach, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, session, user } from '../src/db/schema.js';
import { readComposerHistory } from '../src/services/conversations/composer-history.js';
import type { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, req, type TestServer } from './helpers.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

function boot(): TestServer {
  server = bootServer();
  return server;
}

function thread(s: TestServer, userId: string, id: string): string {
  const now = Date.now();
  const chiefId = `chief-${userId}-${s.team.id}`;
  s.db
    .insert(chief)
    .values({ id: chiefId, userId, teamId: s.team.id, watches: [], wakes: [], createdAt: now })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId,
      teamId: s.team.id,
      projectId: id.endsWith('-p') ? id : null,
      title: id,
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return id;
}

let seq = 0;
function say(
  s: TestServer,
  threadId: string,
  content: unknown,
  extra: { role?: 'user' | 'assistant'; origin?: 'user' | 'synthetic' | null } = {},
): void {
  seq += 1;
  s.db
    .insert(chiefMessage)
    .values({
      id: `m-${seq}`,
      threadId,
      role: extra.role ?? 'user',
      origin: extra.origin === undefined ? 'user' : extra.origin,
      content,
      createdAt: 1_000 + seq,
    })
    .run();
}

async function history(s: TestServer): Promise<string[]> {
  const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/composer-history`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { entries: string[] }).entries;
}

test('history is the owner typed messages across every Coordinator conversation, newest first, each text once', async () => {
  const s = boot();
  const home = thread(s, s.user.id, 'chief-home');
  const project = thread(s, s.user.id, 'chief-proj-p');
  say(s, home, 'fix the login page');
  say(s, project, 'run the tests');
  say(s, home, 'the Coordinator reply', { role: 'assistant', origin: null });
  say(s, home, 'a system nudge', { origin: 'synthetic' });
  say(s, home, { kind: 'chief_notice' });
  say(s, project, '   ');
  say(s, home, ' fix the login page ');
  expect(await history(s)).toEqual(['fix the login page', 'run the tests']);
});

test('another member of the team never sees my history, nor I theirs', async () => {
  const s = boot();
  s.db.insert(user).values({ id: 'u-other', displayName: 'Other' }).run();
  say(s, thread(s, 'u-other', 'chief-other'), 'their secret plan');
  say(s, thread(s, s.user.id, 'chief-mine'), 'my plan');
  expect(await history(s)).toEqual(['my plan']);
});

test(`history keeps the newest ${COMPOSER_HISTORY_LIMIT}`, async () => {
  const s = boot();
  const home = thread(s, s.user.id, 'chief-home');
  for (let n = 0; n < COMPOSER_HISTORY_LIMIT + 20; n++) say(s, home, `message ${n}`);
  const entries = await history(s);
  expect(entries).toHaveLength(COMPOSER_HISTORY_LIMIT);
  expect(entries[0]).toBe(`message ${COMPOSER_HISTORY_LIMIT + 19}`);
  expect(entries.at(-1)).toBe('message 20');
});

test('another team is refused', async () => {
  const s = boot();
  const res = await req(s.app, 'GET', '/api/teams/not-my-team/composer-history');
  expect(res.status).toBeGreaterThanOrEqual(400);
});

test('worker session ownerInputs skip blank entries and merge trimmed text by timestamp', () => {
  const s = boot();
  const now = Date.now();
  s.db
    .insert(session)
    .values({
      id: 'ws-hist-1',
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      status: 'active',
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const store = {
    readSessionMetadata: (id: string) =>
      id === 'ws-hist-1'
        ? {
            ownerInputs: [
              { text: '   ', at: 5000 },
              { text: '  worker follow-up  ', at: 4000 },
            ],
          }
        : null,
  } as unknown as OarStreamStore;
  const result = readComposerHistory(s.db, { teamId: s.team.id, userId: s.user.id }, { store });
  expect(result.entries).toEqual(['worker follow-up']);
});
