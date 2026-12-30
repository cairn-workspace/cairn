import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { imConnection } from '../src/db/schema.js';
import { createImInboundHandler } from '../src/integrations/im/inbound.js';
import type { ImInboundMessage, ImLiveSession } from '../src/integrations/im/types.js';
import { nowMs } from '../src/lib/ids.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;

beforeEach(async () => {
  s = await bootServer();
});

afterEach(async () => {
  s.dispose();
});

function insertConn(id: string) {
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
      pairedSenders: [{ id: 'U-PAIRED', name: 'Alice', chatKey: 'D1', addedAt: now }],
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const row = s.ctx.db.select().from(imConnection).where(eq(imConnection.id, id)).get();
  if (row === undefined) throw new Error('missing connection');
  return row;
}

function makeMsg(overrides: Partial<ImInboundMessage> = {}): ImInboundMessage {
  return {
    messageId: 'm-1',
    chat: { kind: 'direct', key: 'D1', title: null },
    sender: { id: 'U-PAIRED', name: 'Alice' },
    text: 'hello world',
    images: [],
    files: [],
    mentioned: false,
    ...overrides,
  };
}

describe('im inbound', () => {
  test('deduplicates inbound messages, routes pairing for unknown senders, and enforces owner access on commands', () => {
    const row = insertConn('conn-in-1');
    const live = new Map<string, ImLiveSession>([
      [
        'conn-in-1',
        {
          send: async () => {},
          stop: async () => {},
        },
      ],
    ]);
    const recordPairingRequest = vi.fn();
    const enqueueSend = vi.fn();
    const handleStopCommand = vi.fn();
    const handleDirectTaskCommand = vi.fn(() => true);
    const coalesceOrEnqueueInbound = vi.fn();
    const answerCard = vi.fn();

    let isOwner = false;
    const handler = createImInboundHandler({
      db: s.ctx.db,
      attachmentsDir: s.ctx.attachmentsDir,
      live,
      imLocale: () => 'en',
      connRow: (id) => (id === row.id ? row : undefined),
      persistPollOffset: () => {},
      persistAllowlistedOwnerSender: () => {},
      knownSender: (_r, senderId) => senderId === 'U-PAIRED',
      ownerAccessFor: () => isOwner,
      recordPairingRequest,
      recordDiagnostic: () => {},
      markNoticeSenderReachable: () => {},
      enqueueSend,
      answerCard,
      handleStopCommand,
      handleDirectTaskCommand,
      coalesceOrEnqueueInbound,
    });

    handler.onMessage(
      'conn-in-1',
      makeMsg({ messageId: 'm-unk', sender: { id: 'U-UNK', name: 'Bob' } }),
    );
    handler.onMessage(
      'conn-in-1',
      makeMsg({ messageId: 'm-unk', sender: { id: 'U-UNK', name: 'Bob' } }),
    );
    expect(recordPairingRequest).toHaveBeenCalledTimes(1);

    handler.onMessage('conn-in-1', makeMsg({ messageId: 'm-stop-denied', text: 'stop' }));
    expect(enqueueSend).toHaveBeenCalledTimes(1);
    expect(handleStopCommand).not.toHaveBeenCalled();

    isOwner = true;
    handler.onMessage('conn-in-1', makeMsg({ messageId: 'm-stop-ok', text: 'stop' }));
    expect(handleStopCommand).toHaveBeenCalledTimes(1);

    handler.onMessage('conn-in-1', makeMsg({ messageId: 'm-direct', text: '/to #7 check logs' }));
    expect(handleDirectTaskCommand).toHaveBeenCalledWith(
      'conn-in-1',
      row,
      expect.objectContaining({ messageId: 'm-direct' }),
      7,
      'check logs',
    );

    handler.onMessage(
      'conn-in-1',
      makeMsg({
        messageId: 'm-files',
        text: 'see attached',
        files: [
          {
            name: 'a.txt',
            mimeType: 'text/plain',
            dataBase64: Buffer.from('ok').toString('base64'),
          },
          { name: 'missing.bin', mimeType: 'application/octet-stream', dataBase64: null },
        ],
      }),
    );
    expect(coalesceOrEnqueueInbound).toHaveBeenCalledTimes(1);
    const callArgs = coalesceOrEnqueueInbound.mock.calls[0];
    expect(callArgs?.[3]).toHaveLength(1);
    expect(callArgs?.[4]).toBe(1);

    handler.onAction('conn-in-1', {
      messageId: 'act-1',
      chat: { kind: 'direct', key: 'D1', title: null },
      sender: { id: 'U-PAIRED', name: 'Alice' },
      value: 'imcb:req1:0',
    });
    handler.onAction('conn-in-1', {
      messageId: 'act-1',
      chat: { kind: 'direct', key: 'D1', title: null },
      sender: { id: 'U-PAIRED', name: 'Alice' },
      value: 'imcb:req1:0',
    });
    expect(answerCard).toHaveBeenCalledTimes(1);
  });
});
