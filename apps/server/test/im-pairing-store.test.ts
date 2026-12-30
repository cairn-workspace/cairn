import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { imConnection, imPairingRequest } from '../src/db/schema.js';
import { createImPairingStore } from '../src/integrations/im/pairing-store.js';
import { HttpError } from '../src/lib/errors.js';
import { nowMs } from '../src/lib/ids.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;

beforeEach(async () => {
  s = await bootServer();
});

afterEach(async () => {
  s.dispose();
});

function insertConn(
  id: string,
  pairedSenders: { id: string; name: string | null; chatKey: string; addedAt: number }[] = [],
) {
  const now = nowMs();
  s.ctx.db
    .insert(imConnection)
    .values({
      id,
      teamId: s.team.id,
      userId: s.user.id,
      platform: 'slack',
      accountLabel: 'Slack HQ',
      secretCipher: 'sealed',
      pairedSenders,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const row = s.ctx.db.select().from(imConnection).where(eq(imConnection.id, id)).get();
  if (row === undefined) throw new Error('missing connection');
  return row;
}

describe('im pairing-store', () => {
  test('issues a pairing code, approves it via approvePairingCode, and pairs the sender', async () => {
    const sent: { connId: string; text: string }[] = [];
    const diagnostics: string[] = [];
    const store = createImPairingStore({
      db: s.ctx.db,
      ownerAllowlist: new Set(['U-OWNER']),
      imLocale: () => 'en',
      enqueueSend: (connId, msg) => {
        sent.push({ connId, text: msg.text });
      },
      recordDiagnostic: (_row, _kind, detail) => {
        if (detail !== null) diagnostics.push(detail);
      },
    });

    const row = insertConn('conn-1');
    expect(store.knownSender(row, 'U-NEW')).toBe(false);
    expect(store.knownSender(row, 'U-OWNER')).toBe(true);
    expect(store.ownerAccessFor(row, 'U-OWNER')).toBe(true);

    store.recordPairingRequest(row, {
      messageId: 'm1',
      chat: { kind: 'direct', key: 'D1', title: null },
      sender: { id: 'U-NEW', name: 'Alice' },
      text: 'hello',
      images: [],
      files: [],
      mentioned: false,
    });

    expect(sent).toHaveLength(1);
    const codeMatch = /\(([A-Z0-9]{8})\)/.exec(sent[0]?.text ?? '');
    expect(codeMatch).not.toBeNull();
    const code = codeMatch?.[1] ?? '';

    const pending = store.listPairingRequests(s.team.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe('pending');

    const approved = await store.approvePairingCode(s.team.id, code.toLowerCase());
    expect(approved.status).toBe('approved');
    expect(sent).toHaveLength(2);

    const updated = s.ctx.db.select().from(imConnection).where(eq(imConnection.id, 'conn-1')).get();
    expect(updated?.pairedSenders.map((p) => p.id)).toEqual(['U-NEW']);
    expect(diagnostics).toEqual([]);
  });

  test('rejects invalid and expired pairing codes and enforces allowlist persistence', async () => {
    const store = createImPairingStore({
      db: s.ctx.db,
      ownerAllowlist: new Set(['U-ALLOW']),
      imLocale: () => 'en',
      enqueueSend: () => {},
      recordDiagnostic: () => {},
    });

    const row = insertConn('conn-2');
    store.persistAllowlistedOwnerSender(row, {
      messageId: 'm-allow',
      chat: { kind: 'direct', key: 'D-ALLOW', title: null },
      sender: { id: 'U-ALLOW', name: 'Boss' },
      text: 'hi',
      images: [],
      files: [],
      mentioned: false,
    });
    const persisted = s.ctx.db
      .select()
      .from(imConnection)
      .where(eq(imConnection.id, 'conn-2'))
      .get();
    expect(persisted?.pairedSenders.map((p) => p.id)).toEqual(['U-ALLOW']);

    await expect(store.approvePairingCode(s.team.id, 'bad')).rejects.toThrow(HttpError);

    const oldTime = nowMs() - 2 * 60 * 60 * 1000;
    s.ctx.db
      .insert(imPairingRequest)
      .values({
        id: 'req-exp',
        connId: 'conn-2',
        senderId: 'U-EXP',
        senderName: 'Expired',
        chatKey: 'D-EXP',
        status: 'pending',
        codeHash: 'deadbeef',
        requestedAt: oldTime,
        createdAt: oldTime,
        updatedAt: oldTime,
      })
      .run();

    expect(store.listPairingRequests(s.team.id)).toEqual([]);
    await expect(
      store.decidePairingRequest(s.team.id, 'req-exp', 'approved'),
    ).rejects.toMatchObject({
      status: 410,
    });
  });
});
