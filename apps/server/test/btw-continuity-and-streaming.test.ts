import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread } from '../src/db/schema.js';
import {
  askChiefThreadBtw,
  type BtwIsolatedAnswerRequest,
} from '../src/services/btw/btw-side-question.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer } from './helpers.js';

const NOW = 1_750_000_000_000;

function seedChiefThread(s: ReturnType<typeof bootServer>, messageCount: number) {
  const threadId = 'th1';
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: s.team.id,
      userId: s.user.id,
      chiefId: 'chief-1',
      sessionId: 'sess-1',
      sessionOpenedAt: NOW,
      title: 'Main',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  for (let i = 0; i < messageCount; i += 1) {
    s.db
      .insert(chiefMessage)
      .values({
        id: `m-${i}`,
        threadId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i + 1} content`,
        createdAt: NOW + i * 1000,
      })
      .run();
  }
  return threadId;
}

describe('issue #7799: SideChat (/btw) multi-turn continuity, streaming, and truncation indicator', () => {
  test('passes prior SideChat history into follow-up requests without mutating main transcript', async () => {
    const seen: BtwIsolatedAnswerRequest[] = [];
    const s = bootServer({
      btwIsolatedAnswer: async (req) => {
        seen.push(req);
        return { answer: 'Second answer referencing first' };
      },
    });
    const threadId = seedChiefThread(s, 4);

    const res = await askChiefThreadBtw(
      {
        db: s.db,
        team: s.team,
        user: s.user,
        secretBox: s.ctx.secretBox,
        machineHub: s.ctx.machineHub,
        store: oarStreamStoreOf(s.ctx),
        btwIsolatedAnswer: s.ctx.btwIsolatedAnswer,
      },
      s.team.id,
      threadId,
      {
        question: 'Can you elaborate on point 2?',
        history: [{ question: 'What is the plan?', answer: '1. Cache 2. Stream' }],
      },
    );

    expect(res.ok).toBe(true);
    expect(res.persisted).toBe(false);
    expect(res.cacheSafe).toBe(true);
    expect(res.contextTruncated).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.history).toEqual([
      { question: 'What is the plan?', answer: '1. Cache 2. Stream' },
    ]);
    const rows = s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
    expect(rows).toHaveLength(4);
  });

  test('marks contextTruncated=true when isolated fallback exceeds 24 turns', async () => {
    const s = bootServer({
      btwIsolatedAnswer: async () => ({ answer: 'Snapshot answer' }),
    });
    const threadId = seedChiefThread(s, 30);

    const res = await askChiefThreadBtw(
      {
        db: s.db,
        team: s.team,
        user: s.user,
        secretBox: s.ctx.secretBox,
        machineHub: s.ctx.machineHub,
        store: oarStreamStoreOf(s.ctx),
        btwIsolatedAnswer: s.ctx.btwIsolatedAnswer,
      },
      s.team.id,
      threadId,
      { question: 'Summarize the latest state' },
    );

    expect(res.ok).toBe(true);
    expect(res.mode).toBe('isolated_read_only');
    expect(res.contextTruncated).toBe(true);
    expect(res.contextWindow).toEqual({ maxTurns: 24, maxChars: 24_000, totalTurns: 30 });
  });

  test('streams SSE delta and done events when stream=true is requested on /btw route', async () => {
    const s = bootServer({
      btwIsolatedAnswer: async (req) => {
        req.onDelta?.('Hello ');
        req.onDelta?.('streaming world');
        return { answer: 'Hello streaming world' };
      },
    });
    const threadId = seedChiefThread(s, 2);

    const response = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${threadId}/btw`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        question: 'Stream this please',
        stream: true,
        history: [{ question: 'First?', answer: 'First!' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const body = await response.text();
    expect(body).toContain('"type":"delta","delta":"Hello "');
    expect(body).toContain('"type":"delta","delta":"streaming world"');
    expect(body).toContain('"type":"done"');
    expect(body).toContain('"answer":"Hello streaming world"');
  });
});
