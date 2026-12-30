import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';

describe('s126 createRuntimeEnvResolver (no local OAuth carry-over)', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('materializes ONLY DB-provided piAgent.auth and piAgent.providers without carrying over host OAuth tokens', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-s126-pi-env-'));
    tempRoots.push(root);

    const daemonHome = join(root, 'daemon-home');
    const userHome = join(root, 'user-home');

    const userPiDir = join(userHome, '.pi', 'agent');
    const daemonHomesPiDir = join(daemonHome, 'homes', 'pi');
    mkdirSync(userPiDir, { recursive: true });
    mkdirSync(daemonHomesPiDir, { recursive: true });

    writeFileSync(
      join(userPiDir, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'oauth', access: 'host-user-oauth-leak', refresh: 'r1' },
      }),
    );
    writeFileSync(
      join(userPiDir, 'models.json'),
      JSON.stringify({
        defaultModel: 'host-local-model',
        providers: {
          anthropic: { baseUrl: 'https://api.anthropic.com' },
        },
      }),
    );
    writeFileSync(
      join(daemonHomesPiDir, 'auth.json'),
      JSON.stringify({
        'google-antigravity': { type: 'oauth', access: 'daemon-home-oauth-leak' },
      }),
    );

    const dbProviders = {
      'custom-openai': {
        baseUrl: 'https://llm.example.com/v1',
        api: 'openai-completions',
        apiKey: 'sk-db-only',
      },
    };
    const dbAuth = {
      'custom-openai': {
        type: 'api_key' as const,
        key: 'sk-db-only',
      },
    };

    const resolveEnv = createRuntimeEnvResolver({
      home: daemonHome,
      userHome,
      accounts: {
        resolveLaunchEnv: () => ({ env: {} }),
      } as never,
      fetchCredential: async () => ({
        env: {},
        piAgent: {
          allowedProviderIds: ['custom-openai'],
          providers: dbProviders,
          auth: dbAuth,
          hasLoopback: false,
        },
      }),
    });

    const env = await resolveEnv({
      runtime: 'pi',
      accountId: undefined,
      sessionId: 'sess-s126',
      runEpoch: 1,
    });

    const sessionDir = join(daemonHome, 'pi-agent', 'sess-s126');
    expect(env.PI_CODING_AGENT_DIR).toBe(sessionDir);
    expect(env.OAR_PI_AGENT_DIR).toBe(sessionDir);

    const materializedAuth = JSON.parse(readFileSync(join(sessionDir, 'auth.json'), 'utf8'));
    expect(materializedAuth).toEqual(dbAuth);
    expect(materializedAuth).not.toHaveProperty('anthropic');
    expect(materializedAuth).not.toHaveProperty('google-antigravity');

    const materializedModels = JSON.parse(readFileSync(join(sessionDir, 'models.json'), 'utf8'));
    expect(materializedModels).toEqual({ providers: dbProviders });
    expect(materializedModels).not.toHaveProperty('defaultModel');
  });
});
