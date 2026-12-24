import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncCoordinatorPiAgentDir } from '../src/services/oar/oar-pi-agent-dir.js';
import { createProvider } from '../src/services/providers/providers.js';
import { bootServer, type TestServer } from './helpers.js';

describe('s126: syncCoordinatorPiAgentDir does not carry over host Pi OAuth tokens', () => {
  let rootDir: string;
  let hostPiDir: string;
  let dataDir: string;
  let prevPiAgentDir: string | undefined;
  let prevHome: string | undefined;
  let server: TestServer | undefined;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cairn-s126-pi-dir-'));
    const fakeHome = join(rootDir, 'home');
    hostPiDir = join(fakeHome, '.pi', 'agent');
    dataDir = join(rootDir, 'data');
    mkdirSync(hostPiDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(
      join(hostPiDir, 'auth.json'),
      JSON.stringify({
        anthropic: {
          type: 'oauth',
          access: 'host-anthropic-oauth-access-token',
          refresh: 'host-anthropic-oauth-refresh-token',
          expires: 4_102_444_800_000,
        },
        'openai-codex': {
          type: 'oauth',
          access: 'host-codex-oauth-access-token',
          refresh: 'host-codex-oauth-refresh-token',
          expires: 4_102_444_800_000,
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(hostPiDir, 'models.json'),
      JSON.stringify({
        hostExtraFlag: 'should-not-carry-over',
        providers: {
          'host-only-provider': {
            baseUrl: 'https://host-only.example/v1',
            api: 'openai-completions',
            models: [{ id: 'host-model' }],
          },
        },
      }),
      'utf8',
    );

    prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = hostPiDir;
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    server?.dispose();
    server = undefined;
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('writes clean auth.json and models.json strictly from Cairn DB providers without host OAuth carryover', () => {
    server = bootServer({ authToken: 'test-token' });
    const s = server;
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'local-vllm',
          label: 'Local vLLM',
          baseUrl: 'http://127.0.0.1:8000/v1',
          api: 'openai-completions',
          authHeader: true,
          models: [{ id: 'qwen-coder', name: 'Qwen Coder' }],
          apiKey: 'sk-db-local',
        },
      },
    );

    const env = syncCoordinatorPiAgentDir({
      db: s.db,
      box: s.secretBox,
      dataDir,
      teamId: s.team.id,
      allowedProviderIds: new Set(['local-vllm', 'anthropic', 'openai-codex']),
    });

    const materializedDir = env.PI_CODING_AGENT_DIR;
    expect(materializedDir).toBeTruthy();
    expect(env.OAR_PI_AGENT_DIR).toBe(materializedDir);
    expect(env.NO_PROXY).toContain('127.0.0.1');

    const writtenAuth = JSON.parse(readFileSync(join(materializedDir!, 'auth.json'), 'utf8'));
    expect(writtenAuth).toEqual({
      'local-vllm': { type: 'api_key', key: 'sk-db-local' },
    });
    expect(writtenAuth.anthropic).toBeUndefined();
    expect(writtenAuth['openai-codex']).toBeUndefined();

    const writtenModels = JSON.parse(readFileSync(join(materializedDir!, 'models.json'), 'utf8'));
    expect(writtenModels).toMatchObject({
      providers: {
        'local-vllm': {
          baseUrl: 'http://127.0.0.1:8000/v1',
          api: 'openai-completions',
          authHeader: true,
          apiKey: 'sk-db-local',
          models: [expect.objectContaining({ id: 'qwen-coder', name: 'Qwen Coder' })],
        },
      },
    });
    expect(writtenModels.hostExtraFlag).toBeUndefined();
    expect(writtenModels.providers['host-only-provider']).toBeUndefined();
  });
});
