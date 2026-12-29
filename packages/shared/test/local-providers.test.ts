import { describe, expect, test } from 'vitest';
import {
  type LocalProviderFiles,
  localProviderImports,
  localProviders,
} from '../src/models/local-providers.js';
import { PROVIDER_PRESET_DEFAULTS } from '../src/models/provider-preset-data.js';

const opencode = (auth: unknown): LocalProviderFiles => ({ opencode: { auth } });
const pi = (models: unknown, auth: unknown): LocalProviderFiles => ({ pi: { models, auth } });

const relay = (apiKey?: string) => ({
  name: 'Relay',
  api: 'openai-completions',
  baseUrl: 'https://relay.example.com/v1',
  ...(apiKey === undefined ? {} : { apiKey }),
  models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b' }],
});

const states = (files: LocalProviderFiles) =>
  Object.fromEntries(localProviders(files).map((p) => [p.providerId, p.state]));

describe('localProviders', () => {
  test('OpenCode api keys map onto the existing presets', () => {
    const found = localProviders(
      opencode({
        'opencode-go': { type: 'api', key: 'sk-opencode-go' },
        deepseek: { type: 'api', key: 'sk-deepseek' },
        'github-copilot': { type: 'oauth', access: 'token' },
      }),
    );
    const go = found.find((p) => p.providerId === 'opencode-go');
    const deepseek = found.find((p) => p.providerId === 'deepseek');
    expect(go).toMatchObject({
      source: 'opencode',
      label: 'OpenCode Go',
      state: 'ready',
      api: PROVIDER_PRESET_DEFAULTS['opencode-go']?.api,
      baseUrl: PROVIDER_PRESET_DEFAULTS['opencode-go']?.baseUrl,
      models: PROVIDER_PRESET_DEFAULTS['opencode-go']?.models.map((m) => ({
        id: m.id,
        name: m.name,
      })),
    });
    expect(deepseek).toMatchObject({
      source: 'opencode',
      label: 'DeepSeek',
      state: 'ready',
      baseUrl: PROVIDER_PRESET_DEFAULTS.deepseek?.baseUrl,
    });
    expect(states(opencode({ 'github-copilot': { type: 'oauth' } }))).toEqual({
      'github-copilot': 'needs-login',
    });
  });

  test('a Pi api_key without models.json config is importable only into an existing provider', () => {
    const found = localProviders(
      pi({}, { 'anthropic-ultra': { type: 'api_key', key: 'sk-ultra' } }),
    );
    expect(found).toEqual([
      {
        source: 'pi',
        providerId: 'anthropic-ultra',
        label: 'anthropic-ultra',
        api: null,
        baseUrl: '',
        authHeader: false,
        models: [],
        state: 'key-only',
      },
    ]);
    expect(
      localProviderImports(pi({}, { 'anthropic-ultra': { type: 'api_key', key: 'sk-ultra' } }), [
        'anthropic-ultra',
      ]).map((row) => [row.providerId, row.apiKey]),
    ).toEqual([['anthropic-ultra', 'sk-ultra']]);
  });

  test('a Pi credential whose id has a preset is ready with preset metadata', () => {
    const found = localProviders(pi({}, { deepseek: { type: 'api_key', key: 'sk-pi-deepseek' } }));
    expect(found).toEqual([
      {
        source: 'pi',
        providerId: 'deepseek',
        label: 'DeepSeek',
        api: PROVIDER_PRESET_DEFAULTS.deepseek?.api,
        baseUrl: PROVIDER_PRESET_DEFAULTS.deepseek?.baseUrl,
        authHeader: PROVIDER_PRESET_DEFAULTS.deepseek?.authHeader,
        models: PROVIDER_PRESET_DEFAULTS.deepseek?.models.map((m) => ({
          id: m.id,
          name: m.name,
        })),
        state: 'ready',
      },
    ]);
  });

  test('a Pi custom provider keeps its own metadata, which wins over a preset', () => {
    const found = localProviders(
      pi(
        {
          providers: {
            relay: relay('sk-literal'),
            deepseek: {
              api: 'openai-completions',
              baseUrl: 'https://proxy.example.com/v1',
              models: [{ id: 'proxy-model' }],
            },
          },
        },
        { deepseek: { type: 'api_key', key: 'sk-auth' } },
      ),
    );
    expect(found.find((p) => p.providerId === 'relay')).toMatchObject({
      source: 'pi',
      label: 'Relay',
      state: 'ready',
      baseUrl: 'https://relay.example.com/v1',
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'model-b' },
      ],
    });
    expect(found.find((p) => p.providerId === 'deepseek')).toMatchObject({
      baseUrl: 'https://proxy.example.com/v1',
      models: [{ id: 'proxy-model', name: 'proxy-model' }],
      state: 'ready',
    });
  });

  test('OAuth credentials and unmappable ids never become importable', () => {
    expect(
      states(
        pi(
          {
            providers: {
              envName: relay('$RELAY_KEY'),
              command: relay('!security find-generic-password -ws relay'),
              unknownApi: { ...relay('sk-2'), api: 'google-generative-ai' },
              badUrl: { ...relay('sk-3'), baseUrl: 'file:///etc' },
              noModels: { ...relay('sk-4'), models: [] },
            },
          },
          {
            anthropic: { type: 'oauth' },
            unknownOauth: { type: 'oauth' },
          },
        ),
      ),
    ).toEqual({
      envName: 'needs-key',
      command: 'needs-key',
      unknownApi: 'unsupported',
      badUrl: 'unsupported',
      noModels: 'unsupported',
      anthropic: 'needs-login',
      unknownOauth: 'needs-login',
    });
  });

  test('one provider id is listed once, OpenCode first', () => {
    const found = localProviders({
      opencode: { auth: { deepseek: { type: 'api', key: 'sk-opencode' } } },
      pi: { models: {}, auth: { deepseek: { type: 'api_key', key: 'sk-pi' } } },
    });
    expect(found).toEqual([
      expect.objectContaining({ providerId: 'deepseek', source: 'opencode' }),
    ]);
  });

  test('the scan never carries key material', () => {
    const scanned = JSON.stringify(
      localProviders({
        opencode: { auth: { deepseek: { type: 'api', key: 'sk-in-opencode' } } },
        pi: {
          models: { providers: { a: relay('sk-in-models'), b: relay() } },
          auth: { b: { type: 'api_key', key: 'sk-in-auth' } },
        },
      }),
    );
    expect(scanned).not.toContain('sk-in-opencode');
    expect(scanned).not.toContain('sk-in-models');
    expect(scanned).not.toContain('sk-in-auth');
  });

  test('malformed files yield nothing instead of throwing', () => {
    expect(localProviders({})).toEqual([]);
    expect(localProviders({ opencode: { auth: null }, pi: { models: null, auth: null } })).toEqual(
      [],
    );
    expect(
      localProviders({
        opencode: { auth: 'x' },
        pi: { models: { providers: 'x' }, auth: { bad: 3 } },
      }),
    ).toEqual([]);
    expect(
      localProviderImports({ pi: { models: { providers: { bad: 3 } }, auth: {} } }, ['bad']),
    ).toEqual([]);
  });
});

describe('localProviderImports', () => {
  test('returns keys only for the requested ids that have a literal key', () => {
    const imports = localProviderImports(
      {
        opencode: {
          auth: {
            deepseek: { type: 'api', key: 'sk-oc' },
            'github-copilot': { type: 'oauth' },
          },
        },
        pi: { models: { providers: { a: relay('sk-models'), b: relay('$ENV') } }, auth: {} },
      },
      ['deepseek', 'github-copilot', 'a', 'b'],
    );
    expect(imports.map((row) => [row.providerId, row.apiKey])).toEqual([
      ['deepseek', 'sk-oc'],
      ['a', 'sk-models'],
    ]);
  });

  test('Pi escapes resolve to the literal characters', () => {
    const [only] = localProviderImports(pi({ providers: { a: relay('k$$1$!2') } }, {}), ['a']);
    expect(only?.apiKey).toBe('k$1!2');
  });
});
