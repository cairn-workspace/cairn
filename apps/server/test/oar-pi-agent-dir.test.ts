import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, OarRuntimeSession, Runtime } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefTurnUsage, provider, tokenUsage } from '../src/db/schema.js';
import { createKeyfileSecretBox } from '../src/lib/secret-box.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/oar-coordinator-supervisor.js';
import {
  buildPiAgentCredential,
  syncCoordinatorPiAgentDir,
} from '../src/services/oar-pi-agent-dir.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { catalogContextWindow } from '../src/services/provider-catalog.js';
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
    const fakeSession: OarRuntimeSession = {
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
        return { kind: 'accepted' } as never;
      },
      async deliver() {
        return {
          landed: 'rejected',
          inputId: 'in-1',
          code: 'unsupported',
          reason: 'not needed',
        } as never;
      },
      rawEvents(listener: (record: never) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async abort() {
        return { kind: 'accepted' } as never;
      },
      async dispose() {},
    };

    const fakePiRuntime = {
      id: 'pi',
      async installation() {
        return { kind: 'available', version: '1.8.0' } as unknown as AvailableInstallation;
      },
      async session() {
        return fakeSession;
      },
    } as unknown as Runtime;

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
    expect(credModel?.maxTokens).toBe(128_000);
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
    expect(coordModel?.maxTokens).toBe(128_000);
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
});
