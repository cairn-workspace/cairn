import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/testing/test-tmpdir.mjs';
import { routingRule } from '../../src/db/schema.js';
import { createDirectOneShotModels } from '../../src/services/coordinator/coordinator-oneshot.js';
import {
  coordinatorApiKey,
  coordinatorProviders,
} from '../../src/services/coordinator/credentials.js';
import { createProvider } from '../../src/services/providers/providers.js';
import { bootServer } from '../helpers.js';

const dirs: string[] = [];
const disposers: (() => void)[] = [];
const savedHome = process.env.CODEX_HOME;

function jwt(expSeconds: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ exp: expSeconds })}.sig`;
}

function codexHome(token: string | null): string {
  const home = makeTestTempDir('codex-home-');
  dirs.push(home);
  mkdirSync(home, { recursive: true });
  if (token !== null) {
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: token } }));
  }
  return home;
}

afterEach(() => {
  if (savedHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedHome;
  for (const d of disposers.splice(0)) d();
  for (const d of dirs.splice(0)) releaseTestTempDir(d);
});

describe('Codex subscription credential for the in-server Coordinator', () => {
  it('maps the keyless openai-codex provider onto the pi-ai Codex responses API', () => {
    const models = createDirectOneShotModels();
    models.useProvider(
      {
        kind: 'http',
        providerId: 'openai-codex',
        label: 'Codex',
        api: 'openai-responses',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
      },
      () => null,
    );
    expect(models.models.getModel('openai-codex', 'gpt-6.1-sol')).toMatchObject({
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      reasoning: true,
    });
  });

  it.each([
    { modelId: 'gpt-6.1-sol', reasoning: undefined, expected: undefined },
    { modelId: 'gpt-6.1-sol', reasoning: 'minimal' as const, expected: 'low' },
    { modelId: 'gpt-6.1-sol', reasoning: 'high' as const, expected: 'high' },
    { modelId: 'gpt-6-sol', reasoning: undefined, expected: 'none' },
  ])(
    'sends supported reasoning for $modelId at $reasoning',
    async ({ modelId, reasoning, expected }) => {
      const models = createDirectOneShotModels();
      const payload = Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } }),
      ).toString('base64url');
      models.useProvider(
        {
          kind: 'http',
          providerId: 'openai-codex',
          api: 'openai-responses',
          models: [{ id: modelId, name: modelId }],
        },
        () => `test.${payload}.test`,
      );
      let requestBody: { reasoning?: { effort?: string } } | undefined;
      await models.models
        .streamSimple(
          models.models.getModel('openai-codex', modelId)!,
          { messages: [{ role: 'user', content: 'Hello', timestamp: 1 }] },
          {
            reasoning,
            transport: 'sse',
            maxRetries: 0,
            fetch: async (url, init) => {
              const request = new Request(url, init);
              const bytes = Buffer.from(await request.arrayBuffer());
              requestBody = JSON.parse(
                (request.headers.get('content-encoding') === 'zstd'
                  ? zstdDecompressSync(bytes)
                  : bytes
                ).toString('utf8'),
              );
              return Response.json(
                { error: { message: 'Captured by test transport' } },
                { status: 400 },
              );
            },
          },
        )
        .result();
      expect(requestBody).toBeDefined();
      if (expected === undefined) expect(requestBody).not.toHaveProperty('reasoning');
      else expect(requestBody?.reasoning?.effort).toBe(expected);
    },
  );

  it('passes subscription credentials as the API key required by the Codex stream', async () => {
    const models = createDirectOneShotModels();
    const token = jwt(Math.floor(Date.now() / 1000) + 3600);
    models.useProvider(
      {
        kind: 'http',
        providerId: 'openai-codex',
        baseUrl: '',
        api: 'openai-responses',
        authHeader: true,
        models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
      },
      () => token,
    );
    expect(await models.models.getAuth('openai-codex')).toMatchObject({
      auth: { apiKey: token },
    });
  });

  it('ignores the host Codex login: a keyless openai-codex row resolves no route and no key', () => {
    const live = jwt(Math.floor(Date.now() / 1000) + 3600);
    process.env.CODEX_HOME = codexHome(live);
    const s = bootServer();
    disposers.push(() => s.dispose());
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId: 'openai-codex',
          label: 'Codex',
          baseUrl: '',
          api: 'openai-responses',
          models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
        },
        createdBy: s.user.id,
      },
    );
    s.db
      .insert(routingRule)
      .values({
        id: 'rule-codex',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'openai-codex',
        modelId: 'gpt-6.1-sol',
        thinkingLevel: 'low',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(coordinatorProviders({ db: s.db, box: s.secretBox }, s.team.id)).toBeNull();
    expect(coordinatorApiKey({ db: s.db, box: s.secretBox }, s.team.id, 'openai-codex')).toBeNull();
  });

  it('resolves the route and key from the stored openai-codex row', () => {
    process.env.CODEX_HOME = codexHome(null);
    const s = bootServer();
    disposers.push(() => s.dispose());
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId: 'openai-codex',
          label: 'Codex',
          baseUrl: 'https://chatgpt.com/backend-api',
          api: 'openai-responses',
          apiKey: 'stored-codex-token',
          models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
        },
        createdBy: s.user.id,
      },
    );
    s.db
      .insert(routingRule)
      .values({
        id: 'rule-codex',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'openai-codex',
        modelId: 'gpt-6.1-sol',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(coordinatorProviders({ db: s.db, box: s.secretBox }, s.team.id)?.router).toMatchObject({
      provider: 'openai-codex',
      modelId: 'gpt-6.1-sol',
    });
    expect(coordinatorApiKey({ db: s.db, box: s.secretBox }, s.team.id, 'openai-codex')).toBe(
      'stored-codex-token',
    );
  });

  it('never hands the host login to a keyless openai-codex provider with a custom endpoint', () => {
    const live = jwt(Math.floor(Date.now() / 1000) + 3600);
    process.env.CODEX_HOME = codexHome(live);
    const s = bootServer();
    disposers.push(() => s.dispose());
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId: 'openai-codex',
          label: 'Gateway',
          baseUrl: 'https://gateway.example.com/v1',
          api: 'openai-responses',
          models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
        },
        createdBy: s.user.id,
      },
    );
    s.db
      .insert(routingRule)
      .values({
        id: 'rule-codex',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'openai-codex',
        modelId: 'gpt-6.1-sol',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(coordinatorProviders({ db: s.db, box: s.secretBox }, s.team.id)).toBeNull();
    expect(coordinatorApiKey({ db: s.db, box: s.secretBox }, s.team.id, 'openai-codex')).toBeNull();
  });
});
