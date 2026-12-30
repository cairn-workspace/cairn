import type { ImPairedSender } from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  coordinatorInput,
  imPairingRequest,
  notification,
} from '../src/db/schema.js';
import { chunkMarkdownCodeFenceSafe } from '../src/integrations/im/chunking.js';
import { createImService } from '../src/integrations/im/core.js';
import {
  generatePairingCode,
  isPairingExpired,
  isValidPairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_TTL_MS,
  PAIRING_MAX_PENDING,
} from '../src/integrations/im/pairing.js';
import { setImRuntime } from '../src/integrations/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImLiveSession,
  ImOutboundMessage,
} from '../src/integrations/im/types.js';
import { hashCredential } from '../src/lib/hash.js';
import { nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import { bootServer } from './helpers.js';

function fakeImEnv(): ImEnv {
  return {
    fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
    now: () => Date.now(),
    sleep: async () => {},
    connectSocket: () => {
      throw new Error('not used');
    },
  };
}

function fakeSlackSetup() {
  let handlers: ImConnectionHandlers | null = null;
  const sent: ImOutboundMessage[] = [];
  const reactions: { chatKey: string; messageRef: string; emoji: string; action: string }[] = [];
  const statuses: { chatKey: string; text: string }[] = [];
  const cleared: string[] = [];

  const session: ImLiveSession = {
    send: async (msg) => {
      sent.push(msg);
    },
    react: async (chatKey, messageRef, emoji, action) => {
      reactions.push({ chatKey, messageRef, emoji, action });
    },
    postStatus: async (chatKey, text) => {
      statuses.push({ chatKey, text });
      return { chatKey, messageRef: `status-${statuses.length}`, text };
    },
    clearStatus: async (ref) => {
      cleared.push(ref.messageRef);
    },
    stop: async () => {},
  };

  const adapter: ImAdapter = {
    platform: 'slack',
    check: async () => ({ ok: true, accountLabel: 'Test Workspace' }),
    connect: async (_fields, h) => {
      handlers = h;
      h.onStatus('ready');
      return session;
    },
  };

  return {
    adapter,
    sent,
    reactions,
    statuses,
    cleared,
    emitMessage: (msg: Parameters<ImConnectionHandlers['onMessage']>[0]) => {
      if (!handlers) throw new Error('adapter not connected');
      handlers.onMessage(msg);
    },
    emitAction: (action: Parameters<NonNullable<ImConnectionHandlers['onAction']>>[0]) => {
      if (!handlers) throw new Error('adapter not connected');
      handlers.onAction?.(action);
    },
  };
}

afterEach(() => {
  setImRuntime(null);
});

function fakeTypingSetup() {
  let handlers: ImConnectionHandlers | null = null;
  const sent: ImOutboundMessage[] = [];
  const typing: { chatKey: string; state?: 'start' | 'stop' }[] = [];

  const session: ImLiveSession = {
    send: async (msg) => {
      sent.push(msg);
    },
    typing: async (chatKey, state) => {
      typing.push({ chatKey, state });
    },
    stop: async () => {},
  };

  const adapter: ImAdapter = {
    platform: 'wechat',
    check: async () => ({ ok: true, accountLabel: 'WeChat typing test' }),
    connect: async (_fields, h) => {
      handlers = h;
      h.onStatus('ready');
      return session;
    },
  };

  return {
    adapter,
    sent,
    typing,
    emitMessage: (msg: Parameters<ImConnectionHandlers['onMessage']>[0]) => {
      if (!handlers) throw new Error('adapter not connected');
      handlers.onMessage(msg);
    },
  };
}

const OWNER_ACCESS_DENIAL_ZH = '只有所有者才能执行这个操作。';

type TestServer = ReturnType<typeof bootServer>;

async function bootOwnerGateIm(
  opts: { pairedSenders?: ImPairedSender[]; ownerAllowlist?: string } = {},
) {
  const s = bootServer({ vapidKeys: null });
  const fake = fakeSlackSetup();
  const im = createImService({
    db: s.db,
    box: s.secretBox,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    user: { ...s.user, locale: 'zh' },
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    env: fakeImEnv(),
    adapters: { slack: fake.adapter },
    ownerAllowlist: opts.ownerAllowlist ?? 'U-OWNER',
  });
  setImRuntime(im.runtime);
  const conn = await im.createConnection(
    s.team.id,
    'slack',
    { appToken: 'xapp-1-test', botToken: 'xoxb-test' },
    { pairedSenders: opts.pairedSenders ?? [] },
  );
  return { s, fake, im, conn };
}

function createPlainIm(s: TestServer, fake: ReturnType<typeof fakeSlackSetup>) {
  return createImService({
    db: s.db,
    box: s.secretBox,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    env: fakeImEnv(),
    adapters: { slack: fake.adapter },
  });
}

function latestCoordinatorInput(s: TestServer) {
  const row = s.db
    .select()
    .from(coordinatorInput)
    .orderBy(desc(coordinatorInput.createdAt), desc(coordinatorInput.id))
    .get();
  if (row === undefined) throw new Error('expected a coordinator input');
  return row;
}

function claimCoordinatorInput(s: TestServer, id: string): void {
  s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', entryId: `entry-${id}` })
    .where(eq(coordinatorInput.id, id))
    .run();
}

function questionContent(s: TestServer, requestId: string) {
  return askQuestionContentOf(
    s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content,
  );
}

async function createQuestionCard(
  setup: Awaited<ReturnType<typeof bootOwnerGateIm>>,
  input: { senderId: string; chatKey: string; requestId: string },
) {
  setup.fake.emitMessage({
    chat: { key: input.chatKey, kind: 'direct', title: null },
    sender: { id: input.senderId, name: input.senderId },
    text: 'pick something',
    images: [],
    files: [],
    messageId: `m-${input.requestId}-start`,
    mentioned: false,
  });
  const turn = latestCoordinatorInput(setup.s);
  claimCoordinatorInput(setup.s, turn.id);
  createOrGetQuestion(
    {
      db: setup.s.db,
      hub: setup.s.hub,
      convHub: setup.s.convHub,
      user: { ...setup.s.user, locale: 'zh' },
    },
    {
      threadId: turn.threadId,
      requestId: input.requestId,
      questions: [
        {
          header: '选择',
          question: 'Pick one?',
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
      askedFor: [],
    },
  );
  await vi.waitFor(() => {
    expect(
      setup.fake.sent.some(
        (msg) =>
          msg.chatKey === input.chatKey &&
          msg.buttons?.some((row) =>
            row.some((button) => button.value === `imcb:${input.requestId}:0`),
          ),
      ),
    ).toBe(true);
  });
  return turn;
}

describe('chunkMarkdownCodeFenceSafe', () => {
  test('splits long fenced code blocks while closing and reopening fences', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `const line_${i} = ${i};`);
    const md = `Intro text\n\n\`\`\`ts\n${lines.join('\n')}\n\`\`\`\n\nOutro text`;
    const chunks = chunkMarkdownCodeFenceSafe(md, 140);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(140);
      // Every chunk must have balanced ``` fences.
      const fenceCount = (chunk.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
    expect(chunks[0]).toContain('```ts\n');
    expect(chunks[0]?.endsWith('```')).toBe(true);
    expect(chunks[1]?.startsWith('```ts\n')).toBe(true);
    expect(chunks.at(-1)).toContain('Outro text');
  });

  test('supports tilde fences and short text without modification', () => {
    expect(chunkMarkdownCodeFenceSafe('hello world', 100)).toEqual(['hello world']);
    expect(chunkMarkdownCodeFenceSafe('', 100)).toEqual([]);

    const md = `~~~\n${'abcdef\n'.repeat(20)}~~~`;
    const chunks = chunkMarkdownCodeFenceSafe(md, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      const tildes = (chunk.match(/^~~~/gm) ?? []).length;
      expect(tildes % 2).toBe(0);
    }
  });
});

describe('IM pairing code, TTL, limit, and allowlist', () => {
  test('generates 8-char non-ambiguous pairing codes', () => {
    for (let i = 0; i < 20; i++) {
      const code = generatePairingCode();
      expect(code).toHaveLength(8);
      expect(isValidPairingCode(code)).toBe(true);
      for (const ch of code) {
        expect(PAIRING_CODE_ALPHABET).toContain(ch);
        expect('0O1Il').not.toContain(ch);
      }
    }
    expect(isValidPairingCode('ABCD1234')).toBe(false); // contains '1'
    expect(isValidPairingCode('ABCD0EFG')).toBe(false); // contains '0'
  });

  test('enforces max 3 pending requests, 1h TTL, and code approval', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
    });

    const _conn = await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    // 3 pending requests allowed; 4th is dropped.
    for (let i = 1; i <= PAIRING_MAX_PENDING + 1; i++) {
      fake.emitMessage({
        chat: { key: `D${i}`, kind: 'direct', title: null },
        sender: { id: `U${i}`, name: `User ${i}` },
        text: 'hello',
        images: [],
        files: [],
        messageId: `m-${i}`,
        mentioned: false,
      });
    }

    await vi.waitFor(() => {
      expect(fake.sent).toHaveLength(PAIRING_MAX_PENDING);
    });

    const pending = im.listPairingRequests(s.team.id);
    expect(pending).toHaveLength(PAIRING_MAX_PENDING);

    // Extract 8-char code from first pairing reply and approve it.
    const match = /\(([A-Z2-9]{8})\)/.exec(fake.sent[0]?.text ?? '');
    expect(match).not.toBeNull();
    const code = match?.[1] ?? '';
    expect(isValidPairingCode(code)).toBe(true);

    const approved = await im.approvePairingCode(s.team.id, code);
    expect(approved.status).toBe('approved');
    expect(approved.senderId).toBe('U1');

    // Expire U2's request past 1h TTL and verify decidePairingRequest rejects with 410.
    const u2Req = pending.find((r) => r.senderId === 'U2');
    expect(u2Req).toBeDefined();
    const expiredAt = nowMs() - PAIRING_CODE_TTL_MS - 1_000;
    s.db
      .update(imPairingRequest)
      .set({ requestedAt: expiredAt })
      .where((await import('drizzle-orm')).eq(imPairingRequest.id, u2Req!.id))
      .run();

    await expect(im.decidePairingRequest(s.team.id, u2Req!.id, 'approved')).rejects.toMatchObject({
      status: 410,
    });

    await im.shutdown();
  });

  test('a pairing code survives a restart and is stored hashed', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const boot = () => createPlainIm(s, fake);
    const first = boot();
    await first.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    fake.emitMessage({
      chat: { key: 'D-RESTART', kind: 'direct', title: null },
      sender: { id: 'U-RESTART', name: 'Candidate' },
      text: 'hello',
      images: [],
      files: [],
      messageId: 'm-restart-1',
      mentioned: false,
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));

    const code = /\(([A-Z2-9]{8})\)/.exec(fake.sent[0]?.text ?? '')?.[1] ?? '';
    expect(isValidPairingCode(code)).toBe(true);
    const stored = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U-RESTART'))
      .get();
    expect(stored?.codeHash).toBe(hashCredential(code));
    expect(JSON.stringify(stored)).not.toContain(code);

    await first.shutdown();
    const second = boot();
    const approved = await second.approvePairingCode(s.team.id, code);
    expect(approved.status).toBe('approved');
    expect(approved.senderId).toBe('U-RESTART');
    await second.shutdown();
  });

  test('an expired code approval keeps the request pending so the sender can re-pair', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createPlainIm(s, fake);
    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });
    const send = (messageId: string) =>
      fake.emitMessage({
        chat: { key: 'D-EXPIRE', kind: 'direct', title: null },
        sender: { id: 'U-EXPIRE', name: 'Expired' },
        text: 'hello',
        images: [],
        files: [],
        messageId,
        mentioned: false,
      });

    send('m-expire-1');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    const code = /\(([A-Z2-9]{8})\)/.exec(fake.sent[0]?.text ?? '')?.[1] ?? '';
    expect(isValidPairingCode(code)).toBe(true);

    const expiredAt = nowMs() - PAIRING_CODE_TTL_MS - 1_000;
    s.db
      .update(imPairingRequest)
      .set({ requestedAt: expiredAt })
      .where(eq(imPairingRequest.senderId, 'U-EXPIRE'))
      .run();

    await expect(im.approvePairingCode(s.team.id, code)).rejects.toMatchObject({ status: 410 });

    // Denying the expired code must not decide the request: the sender is still
    // pending and can receive a fresh code on the next message.
    const afterExpiry = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U-EXPIRE'))
      .get();
    expect(afterExpiry?.status).toBe('pending');
    expect(afterExpiry?.codeHash).toBeNull();

    send('m-expire-2');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
    const reissuedCode = /\(([A-Z2-9]{8})\)/.exec(fake.sent[1]?.text ?? '')?.[1] ?? '';
    expect(isValidPairingCode(reissuedCode)).toBe(true);
    expect(reissuedCode).not.toBe(code);
    const reissued = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U-EXPIRE'))
      .get();
    expect(reissued?.status).toBe('pending');
    expect(reissued?.requestedAt).toBeGreaterThan(expiredAt);
    expect(reissued?.codeHash).toBe(hashCredential(reissuedCode));

    await im.shutdown();
  });

  test('expired pending requests are hidden from listPairingRequests and deciding them does not permanently block the sender', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createPlainIm(s, fake);
    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });
    const send = (senderId: string, chatKey: string, messageId: string) =>
      fake.emitMessage({
        chat: { key: chatKey, kind: 'direct', title: null },
        sender: { id: senderId, name: senderId },
        text: 'hello',
        images: [],
        files: [],
        messageId,
        mentioned: false,
      });

    send('U-ACTIVE', 'D-ACTIVE', 'm-active-1');
    send('U-STALE', 'D-STALE', 'm-stale-1');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));

    const staleRow = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U-STALE'))
      .get();
    expect(staleRow).toBeDefined();

    const expiredAt = nowMs() - PAIRING_CODE_TTL_MS - 1_000;
    s.db
      .update(imPairingRequest)
      .set({ requestedAt: expiredAt })
      .where(eq(imPairingRequest.id, staleRow!.id))
      .run();

    const listed = im.listPairingRequests(s.team.id);
    expect(listed.map((r) => r.senderId)).toEqual(['U-ACTIVE']);

    await expect(
      im.decidePairingRequest(s.team.id, staleRow!.id, 'approved'),
    ).rejects.toMatchObject({
      status: 410,
    });

    const afterExpiredApprove = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.id, staleRow!.id))
      .get();
    expect(afterExpiredApprove?.status).toBe('pending');
    expect(afterExpiredApprove?.codeHash).toBeNull();

    send('U-STALE', 'D-STALE', 'm-stale-2');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
    const refreshed = im.listPairingRequests(s.team.id);
    expect(refreshed.map((r) => r.senderId)).toContain('U-STALE');
    const approved = await im.decidePairingRequest(s.team.id, staleRow!.id, 'approved');
    expect(approved.status).toBe('approved');

    await im.shutdown();
  });

  test('a re-issued expired request respects the pending cap', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createPlainIm(s, fake);
    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });
    const send = (senderId: string, chatKey: string, messageId: string) =>
      fake.emitMessage({
        chat: { key: chatKey, kind: 'direct', title: null },
        sender: { id: senderId, name: senderId },
        text: 'hello',
        images: [],
        files: [],
        messageId,
        mentioned: false,
      });

    // Fill the three pending slots, then let U4's request expire out of the
    // active count so a fourth sender can take the freed slot.
    send('U4', 'D4', 'm-u4-first');
    send('U1', 'D1', 'm-u1');
    send('U2', 'D2', 'm-u2');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(PAIRING_MAX_PENDING));
    s.db
      .update(imPairingRequest)
      .set({ requestedAt: nowMs() - PAIRING_CODE_TTL_MS - 1_000 })
      .where(eq(imPairingRequest.senderId, 'U4'))
      .run();
    send('U3', 'D3', 'm-u3');
    await vi.waitFor(() => expect(fake.sent).toHaveLength(PAIRING_MAX_PENDING + 1));

    const before = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U4'))
      .get();
    send('U4', 'D4', 'm-u4-second');
    const after = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.senderId, 'U4'))
      .get();

    // The fourth re-issue is refused: U4's expiry is not reset and only the
    // three remaining senders stay active.
    expect(after?.requestedAt).toBe(before?.requestedAt);
    const active = s.db
      .select()
      .from(imPairingRequest)
      .where(eq(imPairingRequest.status, 'pending'))
      .all()
      .filter((row) => !isPairingExpired(row.requestedAt, nowMs()));
    expect(active).toHaveLength(PAIRING_MAX_PENDING);

    await im.shutdown();
  });

  test('separates DM chat access from admin commands and honors owner allowlist', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: { ...s.user, locale: 'zh' },
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
    });

    const conn = await im.createConnection(
      s.team.id,
      'slack',
      { appToken: 'xapp-1-test', botToken: 'xoxb-test' },
      {
        pairedSenders: [
          {
            id: 'U-DM-ONLY',
            name: 'Guest',
            chatKey: 'D-DM',
            addedAt: nowMs(),
            access: 'dm',
          },
        ],
      },
    );
    expect(conn.pairedSenders).toHaveLength(1);

    // DM-only user cannot run admin command `stop`.
    fake.emitMessage({
      chat: { key: 'D-DM', kind: 'direct', title: null },
      sender: { id: 'U-DM-ONLY', name: 'Guest' },
      text: 'stop',
      images: [],
      files: [],
      messageId: 'm-dm-stop',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(fake.sent.some((m) => m.chatKey === 'D-DM' && m.text === OWNER_ACCESS_DENIAL_ZH)).toBe(
        true,
      );
    });

    fake.emitMessage({
      chat: { key: 'D-DM', kind: 'direct', title: null },
      sender: { id: 'U-DM-ONLY', name: 'Guest' },
      text: '/to #1 请处理',
      images: [],
      files: [],
      messageId: 'm-dm-direct',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(
        fake.sent.filter((m) => m.chatKey === 'D-DM' && m.text === OWNER_ACCESS_DENIAL_ZH),
      ).toHaveLength(2);
    });
    expect(fake.sent.some((m) => m.text === 'Admin commands require owner access.')).toBe(false);

    // Allowlisted owner ID can run admin command `stop` without prior pairing row.
    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'stop',
      images: [],
      files: [],
      messageId: 'm-owner-stop',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(
        fake.sent.some((m) => m.chatKey === 'D-OWNER' && m.text !== OWNER_ACCESS_DENIAL_ZH),
      ).toBe(true);
    });

    await im.shutdown();
  });
});

describe('IM owner gate for cards and notices', () => {
  const ownerPairedSender = {
    id: 'U-OWNER',
    name: 'Owner',
    chatKey: 'D-OWNER',
    addedAt: nowMs(),
  };
  const otherPairedSender = {
    id: 'U-OTHER',
    name: 'Other',
    chatKey: 'D-OTHER',
    addedAt: nowMs(),
  };

  const sendAwayNoticeFor = (setup: Awaited<ReturnType<typeof bootOwnerGateIm>>, key: string) => {
    const notificationId = `${setup.s.user.id}:${key}`;
    setup.s.db
      .insert(notification)
      .values({
        id: notificationId,
        teamId: setup.s.team.id,
        userId: setup.s.user.id,
        type: 'build_review',
        entityId: key,
        entityRef: { title: '示例任务', projectId: null, seqNum: null },
        agentName: 'Coordinator',
        agentAvatarUrl: null,
        snippet: '请审核',
        readAt: null,
        createdAt: nowMs(),
        channels: ['in_app'],
        deliveryId: `deliv-${key}`,
        deliveryStatus: 'away',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .run();

    return setup.im.runtime.sendAwayNotice?.({
      teamId: setup.s.team.id,
      entityId: key,
      type: 'build_review',
      notificationId,
      title: '任务「示例任务」等你审核',
      body: '请审核',
      href: `/app/todo/${key}`,
      deliveryId: `deliv-${key}`,
    });
  };

  test('an allowlisted but unpaired owner can answer a pending question card by tap', async () => {
    const setup = await bootOwnerGateIm();
    try {
      await createQuestionCard(setup, {
        senderId: 'U-OWNER',
        chatKey: 'D-OWNER',
        requestId: 'q-owner-tap',
      });

      setup.fake.emitAction({
        chat: { key: 'D-OWNER', kind: 'direct', title: null },
        sender: { id: 'U-OWNER', name: 'Owner' },
        value: 'imcb:q-owner-tap:0',
        messageId: 'tap-owner-card',
      });

      await vi.waitFor(() => {
        expect(questionContent(setup.s, 'q-owner-tap')?.status).toBe('answered');
      });
      expect(questionContent(setup.s, 'q-owner-tap')?.answers).toEqual([
        { header: '选择', choices: ['A'] },
      ]);
    } finally {
      await setup.im.shutdown();
    }
  });

  test('a paired non-owner replying with a card choice gets the localized owner denial', async () => {
    const setup = await bootOwnerGateIm({ pairedSenders: [otherPairedSender] });
    try {
      await createQuestionCard(setup, {
        senderId: 'U-OTHER',
        chatKey: 'D-OTHER',
        requestId: 'q-text-denied',
      });
      setup.fake.sent.splice(0);

      setup.fake.emitMessage({
        chat: { key: 'D-OTHER', kind: 'direct', title: null },
        sender: { id: 'U-OTHER', name: 'Other' },
        text: '1',
        images: [],
        files: [],
        messageId: 'm-text-card-denied',
        mentioned: false,
      });

      await vi.waitFor(() => {
        expect(
          setup.fake.sent.some(
            (msg) => msg.chatKey === 'D-OTHER' && msg.text === OWNER_ACCESS_DENIAL_ZH,
          ),
        ).toBe(true);
      });
      expect(questionContent(setup.s, 'q-text-denied')?.status).toBe('pending');
    } finally {
      await setup.im.shutdown();
    }
  });

  test('a paired non-owner tapping a card button gets the localized owner denial', async () => {
    const setup = await bootOwnerGateIm({ pairedSenders: [otherPairedSender] });
    try {
      await createQuestionCard(setup, {
        senderId: 'U-OTHER',
        chatKey: 'D-OTHER',
        requestId: 'q-tap-denied',
      });
      setup.fake.sent.splice(0);

      setup.fake.emitAction({
        chat: { key: 'D-OTHER', kind: 'direct', title: null },
        sender: { id: 'U-OTHER', name: 'Other' },
        value: 'imcb:q-tap-denied:0',
        messageId: 'tap-other-card-denied',
      });

      await vi.waitFor(() => {
        expect(
          setup.fake.sent.some(
            (msg) => msg.chatKey === 'D-OTHER' && msg.text === OWNER_ACCESS_DENIAL_ZH,
          ),
        ).toBe(true);
      });
      expect(questionContent(setup.s, 'q-tap-denied')?.status).toBe('pending');
    } finally {
      await setup.im.shutdown();
    }
  });

  test('an allowlisted owner who messages directly is stored for away notices', async () => {
    const setup = await bootOwnerGateIm({ pairedSenders: [] });
    try {
      setup.fake.emitMessage({
        chat: { key: 'D-OWNER', kind: 'direct', title: null },
        sender: { id: 'U-OWNER', name: 'Owner' },
        text: 'hello',
        images: [],
        files: [],
        messageId: 'm-owner-first-direct',
        mentioned: false,
      });

      const result = sendAwayNoticeFor(setup, 'away-unpaired-owner');

      expect(result?.sent).toBe(true);
      await vi.waitFor(() => expect(setup.fake.sent).toHaveLength(1));
      expect(setup.fake.sent[0]?.chatKey).toBe('D-OWNER');
      const stored = setup.im
        .listConnections(setup.s.team.id)
        .find((row) => row.id === setup.conn.id);
      expect(stored?.pairedSenders).toContainEqual({
        id: 'U-OWNER',
        name: 'Owner',
        chatKey: 'D-OWNER',
        addedAt: expect.any(Number),
      });
    } finally {
      await setup.im.shutdown();
    }
  });

  test('an away notice goes to the paired owner instead of the first paired sender', async () => {
    const setup = await bootOwnerGateIm({
      pairedSenders: [otherPairedSender, ownerPairedSender],
    });
    try {
      const result = sendAwayNoticeFor(setup, 'away-owner-gate');

      expect(result?.sent).toBe(true);
      await vi.waitFor(() => expect(setup.fake.sent).toHaveLength(1));
      expect(setup.fake.sent[0]?.chatKey).toBe('D-OWNER');
    } finally {
      await setup.im.shutdown();
    }
  });

  test('without an allowlist dm-only paired senders cannot answer cards or receive away notices', async () => {
    const setup = await bootOwnerGateIm({
      ownerAllowlist: '',
      pairedSenders: [
        {
          id: 'U-DM',
          name: 'DM Guest',
          chatKey: 'D-DM',
          addedAt: nowMs(),
          access: 'dm',
        },
        { ...ownerPairedSender, access: 'owner' },
      ],
    });
    try {
      await createQuestionCard(setup, {
        senderId: 'U-DM',
        chatKey: 'D-DM',
        requestId: 'q-no-allowlist-dm',
      });
      setup.fake.sent.splice(0);

      setup.fake.emitMessage({
        chat: { key: 'D-DM', kind: 'direct', title: null },
        sender: { id: 'U-DM', name: 'DM Guest' },
        text: '1',
        images: [],
        files: [],
        messageId: 'm-no-allowlist-card-denied',
        mentioned: false,
      });

      await vi.waitFor(() => {
        expect(
          setup.fake.sent.some(
            (msg) => msg.chatKey === 'D-DM' && msg.text === OWNER_ACCESS_DENIAL_ZH,
          ),
        ).toBe(true);
      });
      expect(questionContent(setup.s, 'q-no-allowlist-dm')?.status).toBe('pending');

      setup.fake.sent.splice(0);
      const result = sendAwayNoticeFor(setup, 'away-no-allowlist-gate');

      expect(result?.sent).toBe(true);
      await vi.waitFor(() => expect(setup.fake.sent).toHaveLength(1));
      expect(setup.fake.sent[0]?.chatKey).toBe('D-OWNER');
    } finally {
      await setup.im.shutdown();
    }
  });
});

describe('IM pickup typing signal', () => {
  test('a paired inbound message starts typing without waiting for the status card delay', async () => {
    const s = bootServer({ vapidKeys: null });
    const fake = fakeTypingSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      user: { ...s.user, locale: 'zh' },
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { wechat: fake.adapter },
      ownerAllowlist: 'wx-owner',
      statusCardDelayMs: 60_000,
    });

    await im.createConnection(s.team.id, 'wechat', { token: 'ilinkbot-test' });

    fake.emitMessage({
      chat: { key: 'wx-owner', kind: 'direct', title: null },
      sender: { id: 'wx-owner', name: null },
      text: 'hello',
      images: [],
      files: [],
      messageId: 'm-typing-1',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(fake.typing).toContainEqual({ chatKey: 'wx-owner', state: 'start' });
    });

    await im.shutdown();
  });
});

describe('3-step non-streaming IM reply contract', () => {
  test('adds pickup reaction immediately and only posts status card after delay', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
      publicUrl: 'https://cairn.example.com',
      statusCardDelayMs: 120,
    });

    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'Analyze this repo',
      images: [],
      files: [],
      messageId: 'm-1',
      mentioned: false,
    });

    // Step 1: pickup reaction immediately, NO status card yet.
    await vi.waitFor(() => {
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-1',
        emoji: 'eyes',
        action: 'add',
      });
    });
    expect(fake.statuses).toHaveLength(0);

    // Step 2: after delay (>15s in prod, 120ms in test), deep-link status card is posted.
    const turn = latestCoordinatorInput(s);
    expect(turn.threadId).not.toBe(turn.id);
    await vi.waitFor(() => {
      expect(fake.statuses).toHaveLength(1);
    });
    expect(fake.statuses[0]?.text).toContain(
      `https://cairn.example.com/app?chief=${encodeURIComponent(turn.threadId)}`,
    );
    expect(fake.statuses[0]?.text).not.toContain('/?thread=');
    expect(fake.statuses[0]?.text).not.toContain(turn.id);

    await im.shutdown();
  });

  test('coalesced inbound turns keep the thread deep-link and settle both message reactions', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
      publicUrl: 'https://cairn.example.com/',
      statusCardDelayMs: 60,
    });

    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'First part',
      images: [],
      files: [],
      messageId: 'm-coalesce-1',
      mentioned: false,
    });
    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'Second part',
      images: [],
      files: [],
      messageId: 'm-coalesce-2',
      mentioned: false,
    });

    const inputs = s.db.select().from(coordinatorInput).all();
    expect(inputs).toHaveLength(1);
    const turn = latestCoordinatorInput(s);
    expect(turn.threadId).not.toBe(turn.id);

    await vi.waitFor(() => {
      expect(fake.statuses).toHaveLength(1);
    });
    expect(fake.statuses[0]?.text).toContain(
      `https://cairn.example.com/app?chief=${encodeURIComponent(turn.threadId)}`,
    );
    expect(fake.statuses[0]?.text).not.toContain('/?thread=');
    expect(fake.statuses[0]?.text).not.toContain(turn.id);
    expect(fake.statuses[0]?.text).not.toContain('//app');

    im.runtime.turnFinished({
      id: turn.id,
      buildId: turn.threadId,
      kind: 'chief',
      status: 'done',
      claimedAt: turn.createdAt,
      createdAt: turn.createdAt,
    });

    await vi.waitFor(() => {
      expect(fake.cleared).toContain('status-1');
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-coalesce-1',
        emoji: 'eyes',
        action: 'remove',
      });
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-coalesce-1',
        emoji: 'white_check_mark',
        action: 'add',
      });
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-coalesce-2',
        emoji: 'eyes',
        action: 'remove',
      });
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-coalesce-2',
        emoji: 'white_check_mark',
        action: 'add',
      });
    });

    await im.shutdown();
  });

  test('omits deep-link parentheses when publicUrl is blank', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
      publicUrl: '',
      statusCardDelayMs: 60,
    });

    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'Hello',
      images: [],
      files: [],
      messageId: 'm-blank-url',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(fake.statuses).toHaveLength(1);
    });
    expect(fake.statuses[0]?.text).not.toContain('http');
    expect(fake.statuses[0]?.text).not.toContain('()');
    expect(fake.statuses[0]?.text.trim().length).toBeGreaterThan(0);

    await im.shutdown();
  });

  test('falls back to CAIRN_WEB_ORIGIN when publicUrl and CAIRN_PUBLIC_URL are unset', async () => {
    const prevPublic = process.env.CAIRN_PUBLIC_URL;
    const prevWebOrigin = process.env.CAIRN_WEB_ORIGIN;
    delete process.env.CAIRN_PUBLIC_URL;
    process.env.CAIRN_WEB_ORIGIN = 'https://cairn-origin.example.com/';
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
      statusCardDelayMs: 60,
    });
    try {
      await im.createConnection(s.team.id, 'slack', {
        appToken: 'xapp-1-test',
        botToken: 'xoxb-test',
      });
      fake.emitMessage({
        chat: { key: 'D-OWNER', kind: 'direct', title: null },
        sender: { id: 'U-OWNER', name: 'Owner' },
        text: 'Hello fallback',
        images: [],
        files: [],
        messageId: 'm-web-origin-fallback',
        mentioned: false,
      });
      const turn = latestCoordinatorInput(s);
      await vi.waitFor(() => {
        expect(fake.statuses).toHaveLength(1);
      });
      expect(fake.statuses[0]?.text).toContain(
        `https://cairn-origin.example.com/app?chief=${encodeURIComponent(turn.threadId)}`,
      );
    } finally {
      await im.shutdown();
      s.dispose();
      if (prevPublic === undefined) delete process.env.CAIRN_PUBLIC_URL;
      else process.env.CAIRN_PUBLIC_URL = prevPublic;
      if (prevWebOrigin === undefined) delete process.env.CAIRN_WEB_ORIGIN;
      else process.env.CAIRN_WEB_ORIGIN = prevWebOrigin;
    }
  });
});
