import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Model, normalizeContext } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  catalogContextWindow,
  MAX_OUTPUT_TOKENS_PER_REQUEST,
} from '../src/accounts/providers/provider-catalog.js';
import { chiefTurnUsage, provider, tokenUsage } from '../src/db/schema.js';
import { createKeyfileSecretBox } from '../src/lib/secret-box.js';
import {
  registerServerAccountsForDb,
  ServerAccountsManager,
} from '../src/machines/server-host-accounts.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  buildPiAgentCredential,
  syncCoordinatorPiAgentDir,
} from '../src/services/oar/oar-pi-agent-dir.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  FAKE_ACCEPTED,
  makeAvailableInstallation,
  makeFakeRejected,
  makeFakeRuntime,
  makeFakeSession,
} from './fake-oar-session.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('syncCoordinatorPiAgentDir & OAR Coordinator usage', () => {
  test('materializes DB providers into 0700/0600 models.json + auth.json, merges host config, and sets NO_PROXY for loopback', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-dir-');
    const hostAgentDir = join(root, 'host-pi-agent');
    const dataDir = join(root, 'server-data');
    mkdirSync(hostAgentDir, { recursive: true });
    writeFileSync(
      join(hostAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'host-existing': {
            baseUrl: 'https://host.example.test/v1',
            api: 'openai-completions',
            models: [{ id: 'host-m', name: 'host-m' }],
          },
        },
      }),
    );
    writeFileSync(
      join(hostAgentDir, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'oauth', access: 'host-oauth' } }),
    );

    const box = createKeyfileSecretBox(join(root, 'secret.key'));
    const plainKey = 'journey-stub-secret-key';
    db.insert(provider)
      .values({
        id: 'prov-journey',
        teamId: team.id,
        kind: 'custom',
        providerId: 'journey-gateway',
        label: 'Journey Gateway',
        baseUrl: 'http://127.0.0.1:41234/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'journey-model', name: 'journey-model' }],
        apiKeyCipher: box.seal(plainKey),
        createdBy: 'u-test',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const prevHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostAgentDir;
    try {
      const env = syncCoordinatorPiAgentDir({
        db,
        box,
        dataDir,
        teamId: team.id,
        allowedProviderIds: new Set(['journey-gateway']),
      });
      expect(env).toBeDefined();
      const agentDir = env?.PI_CODING_AGENT_DIR ?? '';
      expect(agentDir).not.toBe('');
      expect(env?.OAR_PI_AGENT_DIR).toBe(agentDir);
      expect(env?.NO_PROXY).toContain('127.0.0.1');
      expect(env?.NO_PROXY).toContain('localhost');

      expect(statSync(agentDir).mode & 0o777).toBe(0o700);
      const modelsPath = join(agentDir, 'models.json');
      const authPath = join(agentDir, 'auth.json');
      expect(statSync(modelsPath).mode & 0o777).toBe(0o600);
      expect(statSync(authPath).mode & 0o777).toBe(0o600);

      const models = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
        providers: Record<
          string,
          { baseUrl: string; apiKey?: string; models: Array<{ id: string }> }
        >;
      };
      expect(models.providers['host-existing']).toBeUndefined();
      expect(models.providers['journey-gateway']?.baseUrl).toBe('http://127.0.0.1:41234/v1');
      expect(models.providers['journey-gateway']?.apiKey).toBe(plainKey);
      expect(models.providers['journey-gateway']?.models[0]?.id).toBe('journey-model');

      const auth = JSON.parse(readFileSync(authPath, 'utf8')) as Record<
        string,
        { type: string; key?: string; access?: string }
      >;
      expect(auth.anthropic).toBeUndefined();
      expect(auth['journey-gateway']).toEqual({ type: 'api_key', key: plainKey });
      expect(existsSync(join(agentDir, 'extensions', 'cairn-turn-lock.js'))).toBe(true);
    } finally {
      if (prevHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevHostDir;
    }
  });

  test('materializes PI_CODING_AGENT_DIR with extensions/cairn-turn-lock.js even when team has no DB providers', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-no-prov-');
    const hostAgentDir = join(root, 'host-pi-agent');
    const dataDir = join(root, 'server-data');
    mkdirSync(hostAgentDir, { recursive: true });
    writeFileSync(
      join(hostAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'host-only': {
            baseUrl: 'https://host-only.example.test/v1',
            api: 'openai-completions',
            models: [{ id: 'm1', name: 'm1' }],
          },
        },
      }),
    );
    writeFileSync(
      join(hostAgentDir, 'auth.json'),
      JSON.stringify({ openai: { type: 'api_key', key: 'host-key' } }),
    );

    const prevHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostAgentDir;
    try {
      const env = syncCoordinatorPiAgentDir({
        db,
        dataDir,
        teamId: team.id,
        allowedProviderIds: new Set(['openai']),
      });
      expect(env).toBeDefined();
      const agentDir = env?.PI_CODING_AGENT_DIR ?? '';
      expect(agentDir).not.toBe('');
      expect(env?.OAR_PI_AGENT_DIR).toBe(agentDir);
      expect(env?.NO_PROXY).toBeUndefined();

      const extPath = join(agentDir, 'extensions', 'cairn-turn-lock.js');
      expect(existsSync(extPath)).toBe(true);
      expect(statSync(extPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(extPath, 'utf8')).toContain('CAIRN_TURN_LOCK_FILE');

      const models = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')) as {
        providers: Record<string, { baseUrl: string }>;
      };
      expect(models.providers['host-only']).toBeUndefined();
      const auth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8')) as {
        openai?: { key?: string };
      };
      expect(auth.openai).toBeUndefined();
    } finally {
      if (prevHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevHostDir;
    }
  });

  test('records Coordinator usage into token_usage and chief_turn_usage on usage RawEvents', async () => {
    const { db, team, secretBox } = bootServer();
    const root = makeTempDir('cairn-oar-usage-');
    const streamsDir = join(root, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    const store = new OarStreamStore({ db, streamsDir });

    const listeners = new Set<(record: never) => void>();
    const fakeSession = makeFakeSession({
      id: 'native-usage-1',
      async prompt() {
        setTimeout(() => {
          for (const fn of listeners) {
            fn({
              seq: 0,
              receivedAt: Date.now(),
              sessionId: 'native-usage-1',
              kind: 'frame',
              agentPath: [],
              frameType: 'mock/turn',
              body: {
                type: 'assistant',
                events: [
                  { kind: 'text_delta', text: 'Answered.' },
                  {
                    kind: 'usage',
                    usage: {
                      tokens: { input: 12000, output: 12, cacheRead: 0, cacheWrite: 0 },
                      context: { tokens: 12012, contextWindow: 200000, percent: 6 },
                    },
                  },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            } as never);
          }
        }, 5);
        return FAKE_ACCEPTED;
      },
      async deliver() {
        return {
          landed: 'rejected',
          inputId: 'in-1',
          code: 'unsupported',
          reason: 'not needed',
          result: makeFakeRejected('unsupported', 'not needed', 'req-deliver'),
        };
      },
      rawEvents(listener: (record: never) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async abort() {
        return FAKE_ACCEPTED;
      },
      async dispose() {},
    });

    const fakePiRuntime = makeFakeRuntime(
      {
        id: 'pi',
        async installation() {
          return makeAvailableInstallation({ version: '1.8.0' });
        },
        async session() {
          return fakeSession;
        },
      },
      { baseId: 'pi' },
    );

    const supervisor = new OarCoordinatorSupervisor({
      box: secretBox,
      db,
      store,
      streamsDir,
      attachmentsDir: join(root, 'attachments'),
      machineHub: {
        isConnected: () => false,
        sendToMachine: () => false,
        connectionId: () => undefined,
        onDisconnect: () => () => {},
      },
      dataDir: root,
      registry: createCoordinatorRuntimeRegistry({ piRuntime: fakePiRuntime }),
    });

    try {
      const result = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-usage-1',
        kind: 'user',
        prompt: 'hello',
        messageId: 'msg-usage-1',
        model: 'journey-gateway/journey-model',
      });
      expect(result.status).toBe('completed');
      expect(result.assistantText).toBe('Answered.');

      const tu = db.select().from(tokenUsage).where(eq(tokenUsage.buildId, 'thread-usage-1')).all();
      expect(tu).toHaveLength(1);
      expect(tu[0]?.model).toBe('journey-gateway/journey-model');
      expect(tu[0]?.input).toBe(12000);
      expect(tu[0]?.output).toBe(12);

      const ctu = db
        .select()
        .from(chiefTurnUsage)
        .where(eq(chiefTurnUsage.threadId, 'thread-usage-1'))
        .all();
      expect(ctu).toHaveLength(1);
      expect(ctu[0]?.stepId).toBe('msg-usage-1');
      expect(ctu[0]?.contextTokens).toBe(12012);
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('inherits provider-catalog metadata (contextWindow, maxTokens, cost, reasoning, compat.supportsMidConvoEffort) for custom anthropic-messages models in both buildPiAgentCredential and syncCoordinatorPiAgentDir', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-s204-');
    const dataDir = join(root, 'server-data');
    const box = createKeyfileSecretBox(join(root, 'secret.key'));

    db.insert(provider)
      .values({
        id: 'prov-anthropic-ultra',
        teamId: team.id,
        kind: 'custom',
        providerId: 'anthropic-ultra',
        label: 'Anthropic Ultra',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        authHeader: false,
        compat: {},
        models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
        apiKeyCipher: box.seal('sk-ant-test-key'),
        createdBy: 'u-test',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const cred = buildPiAgentCredential({
      db,
      box,
      teamId: team.id,
      allowedProviderIds: new Set(['anthropic-ultra']),
    });
    const credProvider = cred.providers['anthropic-ultra'] as {
      models: Array<{
        id: string;
        input?: string[];
        contextWindow?: number;
        maxTokens?: number;
        reasoning?: boolean;
        cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
        promptCache?: { short?: number; long?: number };
        thinkingLevelMap?: Record<string, string | null>;
        compat?: { supportsMidConvoEffort?: boolean; forceAdaptiveThinking?: boolean };
      }>;
    };
    const credModel = credProvider.models[0];
    expect(credModel?.id).toBe('claude-sonnet-5-5');
    expect(credModel?.contextWindow).toBe(1_000_000);
    expect(credModel?.maxTokens).toBe(MAX_OUTPUT_TOKENS_PER_REQUEST);
    expect(credModel?.reasoning).toBe(true);
    expect(credModel?.input).toEqual(['text', 'image']);
    expect(credModel?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(credModel?.promptCache).toEqual({ short: 300, long: 3600 });
    expect(credModel?.thinkingLevelMap?.off).toBeNull();
    expect(credModel?.compat?.supportsMidConvoEffort).toBe(true);
    expect(credModel?.compat?.forceAdaptiveThinking).toBe(true);
    expect(catalogContextWindow('anthropic-ultra', 'claude-sonnet-5-5')).toBe(1_000_000);

    const env = syncCoordinatorPiAgentDir({
      db,
      box,
      dataDir,
      teamId: team.id,
      allowedProviderIds: new Set(['anthropic-ultra']),
    });
    const agentDir = env.PI_CODING_AGENT_DIR ?? '';
    expect(agentDir).not.toBe('');
    const modelsJson = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')) as {
      providers: Record<
        string,
        {
          models: Array<{
            id: string;
            input?: string[];
            contextWindow?: number;
            maxTokens?: number;
            reasoning?: boolean;
            cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
            promptCache?: { short?: number; long?: number };
            thinkingLevelMap?: Record<string, string | null>;
            compat?: { supportsMidConvoEffort?: boolean; forceAdaptiveThinking?: boolean };
          }>;
        }
      >;
    };
    const coordModel = modelsJson.providers['anthropic-ultra']?.models[0];
    expect(coordModel?.contextWindow).toBe(1_000_000);
    expect(coordModel?.maxTokens).toBe(MAX_OUTPUT_TOKENS_PER_REQUEST);
    expect(coordModel?.reasoning).toBe(true);
    expect(coordModel?.input).toEqual(['text', 'image']);
    expect(coordModel?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(coordModel?.promptCache).toEqual({ short: 300, long: 3600 });
    expect(coordModel?.thinkingLevelMap?.off).toBeNull();
    expect(coordModel?.compat?.supportsMidConvoEffort).toBe(true);
    expect(coordModel?.compat?.forceAdaptiveThinking).toBe(true);
  });

  test('explicit DB model overrides take precedence over catalog defaults', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-s204-override-');
    const box = createKeyfileSecretBox(join(root, 'secret.key'));

    db.insert(provider)
      .values({
        id: 'prov-anthropic-custom',
        teamId: team.id,
        kind: 'custom',
        providerId: 'anthropic-custom',
        label: 'Anthropic Custom',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        authHeader: false,
        compat: {},
        models: [
          {
            id: 'claude-sonnet-5-5',
            name: 'Custom Sonnet',
            contextWindow: 500_000,
            cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
          },
        ],
        apiKeyCipher: box.seal('sk-ant-test-key'),
        createdBy: 'u-test',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const cred = buildPiAgentCredential({
      db,
      box,
      teamId: team.id,
      allowedProviderIds: new Set(['anthropic-custom']),
    });
    const customModel = (
      cred.providers['anthropic-custom'] as {
        models: Array<{
          contextWindow?: number;
          cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
        }>;
      }
    ).models[0];
    expect(customModel?.contextWindow).toBe(500_000);
    expect(customModel?.cost).toEqual({ input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 });
  });

  test('post-compaction anthropic-messages turn with retained thinkingSignature sends thinking-binding-controls-2026-08-01 and drop_block instead of 400', async () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-compaction-s204-');
    const box = createKeyfileSecretBox(join(root, 'secret.key'));

    const captured: Array<{
      betaHeader: string;
      thinking: Record<string, unknown> | undefined;
    }> = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw) as {
          thinking?: {
            type?: string;
            block_binding?: { prefix_mismatch_behavior?: string };
          };
          messages?: Array<{
            role: string;
            content: Array<{ type: string; signature?: string }>;
          }>;
        };
        const betaHeader = String(req.headers['anthropic-beta'] ?? '');
        captured.push({ betaHeader, thinking: body.thinking });

        const hasStaleThinkingSignature = (body.messages ?? []).some(
          (m) =>
            m.role === 'assistant' &&
            Array.isArray(m.content) &&
            m.content.some(
              (b) => b.type === 'thinking' && b.signature === 'sig-pre-compaction-stale',
            ),
        );
        const hasDropBlock =
          betaHeader.includes('thinking-binding-controls-2026-08-01') &&
          body.thinking?.block_binding?.prefix_mismatch_behavior === 'drop_block';

        if (hasStaleThinkingSignature && !hasDropBlock) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message:
                  'messages.1.content.0: Invalid signature in thinking block. The block is bound to a different conversation.',
              },
            }),
          );
          return;
        }

        const sse = [
          'event: message_start',
          `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_s204', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } })}`,
          '',
          'event: content_block_start',
          `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
          '',
          'event: content_block_delta',
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Compacted turn succeeded.' } })}`,
          '',
          'event: content_block_stop',
          `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          '',
          'event: message_delta',
          `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })}`,
          '',
          'event: message_stop',
          `data: ${JSON.stringify({ type: 'message_stop' })}`,
          '',
        ].join('\n');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      db.insert(provider)
        .values({
          id: 'prov-anthropic-ultra-compact',
          teamId: team.id,
          kind: 'custom',
          providerId: 'anthropic-ultra',
          label: 'Anthropic Ultra',
          baseUrl,
          api: 'anthropic-messages',
          authHeader: false,
          compat: {},
          models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
          apiKeyCipher: box.seal('sk-ant-test-key'),
          createdBy: 'u-test',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();

      const cred = buildPiAgentCredential({
        db,
        box,
        teamId: team.id,
        allowedProviderIds: new Set(['anthropic-ultra']),
      });
      const resolvedModel = (
        cred.providers['anthropic-ultra'] as {
          models: Array<{
            id: string;
            name: string;
            input: ('text' | 'image')[];
            reasoning: boolean;
            contextWindow: number;
            maxTokens: number;
            cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
            compat?: Model<'anthropic-messages'>['compat'];
          }>;
        }
      ).models[0];
      expect(resolvedModel).toBeDefined();
      if (!resolvedModel) throw new Error('expected resolved anthropic-ultra model');

      const compactedContext = normalizeContext({
        systemPrompt: 'Compacted summary prefix.',
        messages: [
          {
            role: 'user' as const,
            content: 'Summary of earlier work.',
            timestamp: Date.now() - 2000,
          },
          {
            role: 'assistant' as const,
            api: 'anthropic-messages' as const,
            provider: 'anthropic-ultra',
            model: 'claude-sonnet-5-5',
            content: [
              {
                type: 'thinking' as const,
                thinking: 'pre-compaction reasoning',
                thinkingSignature: 'sig-pre-compaction-stale',
              },
              { type: 'text' as const, text: 'Previous partial step.' },
            ],
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop' as const,
            timestamp: Date.now() - 1000,
          },
          { role: 'user' as const, content: 'Continue after compaction.', timestamp: Date.now() },
        ],
      });

      const streams = anthropicMessagesApi();

      const bareModel: Model<'anthropic-messages'> = {
        id: 'claude-sonnet-5-5',
        name: 'claude-sonnet-5-5',
        api: 'anthropic-messages',
        provider: 'anthropic-ultra',
        baseUrl,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
      };

      const bareRes = await streams
        .streamSimple(bareModel, compactedContext, { apiKey: 'sk-ant-test-key' })
        .result();
      expect(bareRes.stopReason).toBe('error');
      expect(bareRes.errorMessage).toContain('Invalid signature in thinking block');

      const catalogModelObj: Model<'anthropic-messages'> = {
        ...resolvedModel,
        api: 'anthropic-messages',
        provider: 'anthropic-ultra',
        baseUrl,
      };

      const fixedRes = await streams
        .streamSimple(catalogModelObj, compactedContext, { apiKey: 'sk-ant-test-key' })
        .result();
      expect(fixedRes.stopReason).toBe('stop');
      expect(fixedRes.content).toEqual([{ type: 'text', text: 'Compacted turn succeeded.' }]);

      const lastReq = captured.at(-1);
      expect(lastReq?.betaHeader).toContain('thinking-binding-controls-2026-08-01');
      expect(lastReq?.thinking).toMatchObject({
        type: 'adaptive',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('buildPiAgentCredential and syncCoordinatorPiAgentDir enforce allowedProviderIds, keyless providers, loopback detection, invalid URLs, and NO_PROXY merging', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-gating-');
    const dataDir = join(root, 'server-data');
    const box = createKeyfileSecretBox(join(root, 'secret.key'));
    const now = Date.now();
    db.insert(provider)
      .values([
        {
          id: 'prov-allowed-keyed',
          teamId: team.id,
          kind: 'custom',
          providerId: 'allowed-keyed',
          label: 'Allowed Keyed',
          baseUrl: 'https://api.allowed.example/v1',
          api: 'openai-completions',
          authHeader: true,
          compat: {},
          models: [{ id: 'm1', name: 'm1' }],
          apiKeyCipher: box.seal('sk-allowed'),
          createdBy: 'u-test',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'prov-disallowed-keyed',
          teamId: team.id,
          kind: 'custom',
          providerId: 'disallowed-keyed',
          label: 'Disallowed Keyed',
          baseUrl: 'https://api.disallowed.example/v1',
          api: 'openai-completions',
          authHeader: true,
          compat: {},
          models: [{ id: 'm2', name: 'm2' }],
          apiKeyCipher: box.seal('sk-disallowed'),
          createdBy: 'u-test',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'prov-allowed-keyless',
          teamId: team.id,
          kind: 'custom',
          providerId: 'allowed-keyless',
          label: 'Allowed Keyless',
          baseUrl: 'not-a-valid-url',
          api: 'openai-completions',
          authHeader: true,
          compat: {},
          models: [{ id: 'm3', name: 'm3' }],
          apiKeyCipher: '',
          createdBy: 'u-test',
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const allowed = new Set(['allowed-keyed', 'allowed-keyless']);
    const cred = buildPiAgentCredential({ db, box, teamId: team.id, allowedProviderIds: allowed });
    expect(cred.hasLoopback).toBe(false);
    expect((cred.providers['allowed-keyed'] as { apiKey?: string }).apiKey).toBe('sk-allowed');
    expect((cred.providers['disallowed-keyed'] as { apiKey?: string }).apiKey).toBeUndefined();
    expect((cred.providers['allowed-keyless'] as { apiKey?: string }).apiKey).toBeUndefined();
    expect(cred.auth['allowed-keyed']).toEqual({ type: 'api_key', key: 'sk-allowed' });
    expect(cred.auth['disallowed-keyed']).toBeUndefined();
    expect(cred.auth['allowed-keyless']).toBeUndefined();

    const envNoLoop = syncCoordinatorPiAgentDir({
      db,
      box,
      dataDir,
      teamId: team.id,
      allowedProviderIds: allowed,
    });
    expect(envNoLoop.NO_PROXY).toBeUndefined();
    const modelsNoLoop = JSON.parse(
      readFileSync(join(envNoLoop.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8'),
    ) as { providers: Record<string, { apiKey?: string }> };
    const authNoLoop = JSON.parse(
      readFileSync(join(envNoLoop.PI_CODING_AGENT_DIR ?? '', 'auth.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(modelsNoLoop.providers['allowed-keyed']?.apiKey).toBe('sk-allowed');
    expect(modelsNoLoop.providers['disallowed-keyed']?.apiKey).toBeUndefined();
    expect(modelsNoLoop.providers['allowed-keyless']?.apiKey).toBeUndefined();
    expect(authNoLoop['allowed-keyed']).toEqual({ type: 'api_key', key: 'sk-allowed' });
    expect(authNoLoop['disallowed-keyed']).toBeUndefined();
    expect(authNoLoop['allowed-keyless']).toBeUndefined();

    db.insert(provider)
      .values({
        id: 'prov-loopback',
        teamId: team.id,
        kind: 'custom',
        providerId: 'local-gw',
        label: 'Local GW',
        baseUrl: 'http://127.0.0.1:41999/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'm4', name: 'm4' }],
        apiKeyCipher: box.seal('sk-local'),
        createdBy: 'u-test',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const credLoop = buildPiAgentCredential({
      db,
      box,
      teamId: team.id,
      allowedProviderIds: new Set(['local-gw']),
    });
    expect(credLoop.hasLoopback).toBe(true);

    const prevNoProxy = process.env.NO_PROXY;
    process.env.NO_PROXY = 'corp.internal, , 10.0.0.1';
    try {
      const envLoop = syncCoordinatorPiAgentDir({
        db,
        box,
        dataDir,
        teamId: team.id,
        allowedProviderIds: new Set(['local-gw']),
      });
      expect(envLoop.NO_PROXY).toBe('corp.internal,10.0.0.1,127.0.0.1,localhost');
    } finally {
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
    }
  });

  test('syncCoordinatorPiAgentDir merges server-host accounts unless disabled or shadowed by DB providers and detects server loopback overrides', () => {
    const { db, team } = bootServer();
    const root = makeTempDir('cairn-pi-agent-srv-');
    const dataDir = join(root, 'server-data');
    const box = createKeyfileSecretBox(join(root, 'secret.key'));
    const now = Date.now();

    const acctDir = join(dataDir, 'server-accounts', 'codex', 'acct-1');
    mkdirSync(acctDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'server-accounts', 'state.json'),
      JSON.stringify({
        version: 1,
        deviceId: 'dev-1',
        vendors: {
          codex: {
            activeAccountId: 'acct-1',
            order: ['acct-1'],
            accounts: {
              'acct-1': { id: 'acct-1', label: 'Codex Loop', createdAt: now, updatedAt: now },
            },
          },
          xai: { activeAccountId: null, order: [], accounts: {} },
          copilot: { activeAccountId: null, order: [], accounts: {} },
        },
      }),
    );
    writeFileSync(
      join(acctDir, 'auth.json'),
      JSON.stringify({ 'openai-codex': { type: 'api_key', key: 'srv-codex-key' } }),
    );
    writeFileSync(
      join(acctDir, 'models.json'),
      JSON.stringify({
        providers: {
          'openai-codex': {
            baseUrl: 'http://127.0.0.1:45555/v1',
            api: 'openai-responses',
            authHeader: true,
            models: [{ id: 'gpt-5.4', name: 'gpt-5.4' }],
          },
        },
      }),
    );

    const mgr = new ServerAccountsManager({ dataDir });
    registerServerAccountsForDb(db, mgr);

    const envDisabled = syncCoordinatorPiAgentDir({
      db,
      box,
      dataDir,
      teamId: team.id,
      allowedProviderIds: new Set(['openai-codex']),
      includeServerAccounts: false,
    });
    expect(envDisabled.NO_PROXY).toBeUndefined();
    const authDisabled = JSON.parse(
      readFileSync(join(envDisabled.PI_CODING_AGENT_DIR ?? '', 'auth.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(authDisabled['openai-codex']).toBeUndefined();

    const envEnabled = syncCoordinatorPiAgentDir({
      db,
      box,
      dataDir,
      teamId: team.id,
      allowedProviderIds: new Set(['openai-codex']),
    });
    expect(envEnabled.NO_PROXY).toContain('127.0.0.1');
    const authEnabled = JSON.parse(
      readFileSync(join(envEnabled.PI_CODING_AGENT_DIR ?? '', 'auth.json'), 'utf8'),
    ) as Record<string, unknown>;
    const modelsEnabled = JSON.parse(
      readFileSync(join(envEnabled.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8'),
    ) as { providers: Record<string, { baseUrl?: string }> };
    expect(authEnabled['openai-codex']).toEqual({ type: 'api_key', key: 'srv-codex-key' });
    expect(modelsEnabled.providers['openai-codex']?.baseUrl).toBe('http://127.0.0.1:45555/v1');

    db.insert(provider)
      .values({
        id: 'prov-db-codex',
        teamId: team.id,
        kind: 'custom',
        providerId: 'openai-codex',
        label: 'DB Codex',
        baseUrl: 'https://db-codex.example/v1',
        api: 'openai-responses',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-5.4', name: 'gpt-5.4' }],
        apiKeyCipher: box.seal('db-codex-key'),
        createdBy: 'u-test',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const envShadowed = syncCoordinatorPiAgentDir({
      db,
      box,
      dataDir,
      teamId: team.id,
      allowedProviderIds: new Set(['openai-codex']),
    });
    expect(envShadowed.NO_PROXY).toBeUndefined();
    const authShadowed = JSON.parse(
      readFileSync(join(envShadowed.PI_CODING_AGENT_DIR ?? '', 'auth.json'), 'utf8'),
    ) as Record<string, unknown>;
    const modelsShadowed = JSON.parse(
      readFileSync(join(envShadowed.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8'),
    ) as { providers: Record<string, { baseUrl?: string }> };
    expect(authShadowed['openai-codex']).toEqual({ type: 'api_key', key: 'db-codex-key' });
    expect(modelsShadowed.providers['openai-codex']?.baseUrl).toBe('https://db-codex.example/v1');
  });
});
