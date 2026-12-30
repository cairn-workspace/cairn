import { clearRegisteredSecretsForTest, registerSecretValue } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, chiefMessage, message, project, secret, todo } from '../src/db/schema.js';
import { createSlackAdapter } from '../src/integrations/im/slack.js';
import type { ImOutboundMessage } from '../src/integrations/im/types.js';
import { createWechatAdapter } from '../src/integrations/im/wechat.js';
import { createServerLogger } from '../src/lib/logger.js';
import { insertMessageRow } from '../src/services/conversations/transcript.js';
import { buildCoordinatorDiagnostics } from '../src/services/coordinator/coordinator-diagnostics.js';
import {
  coordinatorThreadRow,
  ensureChief,
  upsertChiefMessage,
} from '../src/services/coordinator/coordinator-store.js';
import {
  createSecret,
  deleteSecret,
  syncRegisteredTeamSecrets,
  updateSecret,
} from '../src/services/integrations/secrets.js';
import { upsertMessage } from '../src/services/machines/machine-deps.js';
import { readRunTrace } from '../src/services/oar/run-trace.js';
import { bootServer } from './helpers.js';
import { insertStepFixture } from './step-groups-fixture.js';

afterEach(() => {
  clearRegisteredSecretsForTest();
});

function expectMaskedPreservingSafe(
  text: string,
  secrets: readonly string[],
  safeStrings: readonly string[],
): void {
  let stripped = text;
  for (const safe of safeStrings) {
    expect(text).toContain(safe);
    stripped = stripped.replaceAll(safe, '');
  }
  for (const sec of secrets) {
    expect(stripped).not.toContain(sec);
  }
}

describe('centralized secret redaction wiring', () => {
  test('team secrets and ephemeral OAuth codes are redacted across logs, diagnostics, traces, persisted text/thinking, and IM replies while keeping emails and domains intact', async () => {
    const s = bootServer();
    const secretVal = ['cairn-saved', 'secret-9988'].join('-');
    const rotatedVal = ['cairn-rotated', 'secret-7766'].join('-');
    const oauthCode = ['oauth', 'ephemeral', 'code-5544'].join('_');
    const safeEmail = `owner@${secretVal}.example.com`;
    const safeDomain = `https://${secretVal}.example.com/status`;

    const created = createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'API_SECRET', value: secretVal },
    );
    registerSecretValue(oauthCode);

    const logLines: string[] = [];
    const logger = createServerLogger(
      [],
      { level: 'info' },
      { write: (line) => logLines.push(line) },
    );
    logger.info(
      { callback: `http://127.0.0.1:8787/api/oauth/callback?code=${oauthCode}`, email: safeEmail },
      `secret ${secretVal} on ${safeDomain}`,
    );
    expect(logLines).toHaveLength(1);
    expectMaskedPreservingSafe(logLines[0] ?? '', [secretVal, oauthCode], [safeEmail, safeDomain]);
    expect(logLines[0]).toContain('[REDACTED]');

    const now = Date.now();
    s.db
      .insert(project)
      .values({
        id: 'proj-redact-1',
        teamId: s.team.id,
        name: 'redact-proj',
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-redact-1',
        teamId: s.team.id,
        projectId: 'proj-redact-1',
        title: 'Verify redaction',
        phase: 'failed',
        phaseAt: now,
        seqNum: 9001,
        latestBuildId: 'build-redact-1',
      })
      .run();
    s.db
      .insert(build)
      .values({
        id: 'build-redact-1',
        todoId: 'todo-redact-1',
        withPlan: false,
        triggerSource: 'user',
        errorMessage: `Failed using ${secretVal} and code=${oauthCode} for ${safeEmail} on ${safeDomain}`,
        createdAt: now - 10_000,
      })
      .run();
    insertStepFixture(s.db, {
      id: 'step-redact-1',
      buildId: 'build-redact-1',
      kind: 'build',
      status: 'failed',
      createdAt: now - 10_000,
      finishedAt: now - 1_000,
    });

    upsertMessage(
      { db: s.db },
      {
        id: 'm-assistant-1',
        conversationId: 'build-redact-1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: `Thinking secret=${secretVal} code=${oauthCode}` },
          { type: 'text', text: `Reply ${secretVal} and ${safeEmail} and ${safeDomain}` },
        ],
        createdAt: 1000,
      },
    );
    insertMessageRow({ db: s.db }, 'build-redact-1', {
      id: 'm-user-1',
      role: 'user',
      content: `User pasted ${oauthCode}`,
      createdAt: 1001,
    });

    const storedThreadRows = s.db
      .select()
      .from(message)
      .where(eq(message.conversationId, 'build-redact-1'))
      .all();
    const serializedThread = JSON.stringify(storedThreadRows);
    expectMaskedPreservingSafe(serializedThread, [secretVal, oauthCode], [safeEmail, safeDomain]);

    const chiefThread = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id));
    upsertChiefMessage(s.db, {
      id: 'cm-assistant-1',
      threadId: chiefThread.id,
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `Chief thinking ${secretVal}` },
        { type: 'text', text: `Chief reply ${oauthCode} to ${safeEmail}` },
      ],
      createdAt: 1002,
    });
    const storedChief = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'cm-assistant-1'))
      .get();
    expectMaskedPreservingSafe(JSON.stringify(storedChief), [secretVal, oauthCode], [safeEmail]);

    const trace = readRunTrace(s.db, s.team.id, 'build-redact-1', true);
    const traceJson = JSON.stringify(trace);
    expectMaskedPreservingSafe(traceJson, [secretVal, oauthCode], [safeEmail, safeDomain]);

    const diagnostics = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user },
      s.team.id,
    );
    const diagJson = JSON.stringify(diagnostics);
    // Diagnostics no longer carry per-step failure text (the legacy step queue
    // was retired), so there is no surface left that must echo the safe
    // strings; the invariant here is only that secrets stay masked.
    expectMaskedPreservingSafe(diagJson, [secretVal, oauthCode], []);

    const slackPayloads: string[] = [];
    const slack = createSlackAdapter({
      createApp: () => ({
        app: {
          client: {
            auth: { test: async () => ({ ok: true, user_id: 'U1' }) },
            users: { info: async () => ({}) },
            chat: {
              postMessage: async (args: Record<string, unknown>) => {
                slackPayloads.push(JSON.stringify(args));
                return { ts: '1.1' };
              },
              update: async () => ({}),
              delete: async () => ({}),
            },
            reactions: { add: async () => ({}), remove: async () => ({}) },
          } as never,
          event: () => {},
          action: () => {},
          start: async () => {},
          stop: async () => {},
        },
      }),
    });
    const slackConn = await slack.connect(
      {
        appToken: ['xapp', 'test', '1234567890'].join('-'),
        botToken: ['xoxb', 'test', '1234567890'].join('-'),
      },
      { onStatus: () => {}, onMessage: () => {} },
      {
        fetch: globalThis.fetch,
        connectSocket: () => ({ send: () => {}, close: () => {} }),
        sleep: async () => {},
        now: () => Date.now(),
      },
    );
    await slackConn.send({
      chatKey: 'C1',
      text: `Secret ${secretVal} code ${oauthCode} for ${safeEmail} at ${safeDomain}`,
    } satisfies ImOutboundMessage);
    await slackConn.stop();
    expectMaskedPreservingSafe(
      slackPayloads[0] ?? '',
      [secretVal, oauthCode],
      [safeEmail, safeDomain],
    );

    const wechatPayloads: string[] = [];
    const wechat = createWechatAdapter();
    const wechatConn = await wechat.connect(
      { token: 'wx-bot-tok-123456', baseUrl: 'https://ilink.test/' },
      { onStatus: () => {}, onMessage: () => {} },
      {
        fetch: (async (url, init) => {
          const href = String(url);
          if (href.includes('sendmessage')) {
            wechatPayloads.push(String(init?.body ?? ''));
            return new Response(JSON.stringify({ ret: 0 }));
          }
          if (href.includes('getupdates')) {
            return new Response(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: '1' }));
          }
          return new Response(JSON.stringify({ ret: 0 }));
        }) as typeof fetch,
        connectSocket: () => ({ send: () => {}, close: () => {} }),
        sleep: async () => {},
        now: () => Date.now(),
      },
    );
    await wechatConn.send({
      chatKey: 'wx-user-1',
      text: `Secret ${secretVal} code ${oauthCode} for ${safeEmail}`,
    });
    await wechatConn.stop();
    expectMaskedPreservingSafe(wechatPayloads[0] ?? '', [secretVal, oauthCode], [safeEmail]);

    updateSecret({ db: s.db, box: s.secretBox }, s.team.id, created.id, { value: rotatedVal });
    const rotatedLines: string[] = [];
    const rotatedLogger = createServerLogger(
      [],
      { level: 'info' },
      { write: (line) => rotatedLines.push(line) },
    );
    rotatedLogger.info(`rotated=${rotatedVal} old=${secretVal}`);
    expect(rotatedLines[0]).not.toContain(rotatedVal);
    expect(rotatedLines[0]).toContain(secretVal);

    deleteSecret({ db: s.db, box: s.secretBox }, s.team.id, created.id);
    const deletedLines: string[] = [];
    const deletedLogger = createServerLogger(
      [],
      { level: 'info' },
      { write: (line) => deletedLines.push(line) },
    );
    deletedLogger.info(`deleted=${rotatedVal}`);
    expect(deletedLines[0]).toContain(rotatedVal);
  });

  test('syncRegisteredTeamSecrets logs a warning on undecryptable ciphertext and still registers valid secrets', () => {
    const s = bootServer();
    const validVal = ['cairn-valid', 'secret-4433'].join('-');
    const created = createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'VALID_KEY', value: validVal },
    );
    const broken = createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'BROKEN_KEY', value: 'temp-value-1234' },
    );
    s.db
      .update(secret)
      .set({ valueCipher: 'corrupted-ciphertext-not-valid' })
      .where(eq(secret.id, broken.id))
      .run();

    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    syncRegisteredTeamSecrets({
      db: s.db,
      box: s.secretBox,
      logger: {
        warn(obj, msg) {
          warnings.push({ obj, msg });
        },
      },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.obj.secretId).toBe(broken.id);
    expect(warnings[0]?.msg).toContain('decrypt');
    expect(created.id).not.toBe(broken.id);

    const logLines: string[] = [];
    const logger = createServerLogger(
      [],
      { level: 'info' },
      { write: (line) => logLines.push(line) },
    );
    logger.info(`still-redacted=${validVal}`);
    expect(logLines[0]).not.toContain(validVal);
    expect(logLines[0]).toContain('[REDACTED]');
  });
});
