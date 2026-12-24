import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { message } from '../src/db/schema.js';
import { upsertMessage } from '../src/services/machines/machine-deps.js';
import { bootServer } from './helpers.js';

test('upsertMessage persists origin and keeps it across conflict updates', () => {
  const s = bootServer();
  upsertMessage(s.svc, {
    id: 'm-1',
    conversationId: 'conv-1',
    role: 'user',
    content: 'v1',
    createdAt: 1,
    origin: 'user',
  });
  upsertMessage(s.svc, {
    id: 'm-1',
    conversationId: 'conv-1',
    role: 'user',
    content: 'v2',
    createdAt: 2,
    origin: 'user',
  });
  const row = s.db.select().from(message).where(eq(message.id, 'm-1')).get();
  expect(row?.origin).toBe('user');
  upsertMessage(s.svc, {
    id: 'm-1',
    conversationId: 'conv-1',
    role: 'user',
    content: 'v3',
    createdAt: 4,
  });
  expect(s.db.select().from(message).where(eq(message.id, 'm-1')).get()?.origin).toBe('user');
  upsertMessage(s.svc, {
    id: 'm-2',
    conversationId: 'conv-1',
    role: 'user',
    content: 'unmarked',
    createdAt: 3,
  });
  expect(s.db.select().from(message).where(eq(message.id, 'm-2')).get()?.origin).toBeNull();
});
