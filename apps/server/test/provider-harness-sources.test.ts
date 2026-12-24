import { PROVIDER_XAI_PRESET } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, provider } from '../src/db/schema.js';
import {
  asInServer,
  asTask,
  getProvidersEnvelope,
  listAcpSources,
  listActiveTeamMachines,
  listAntigravitySources,
  listCatalogOarHarnessSources,
  listClaudeCodeSources,
  listDevinSources,
  listProviders,
  providerPresets,
  readProviderOrder,
  writeProviderOrder,
} from '../src/services/providers/provider-harness-sources.js';
import { bootServer, insertMachine } from './helpers.js';

describe('provider-harness-sources', () => {
  test('returns provider presets, ordering, and envelope with and without snapshot', () => {
    const presets = providerPresets();
    expect(presets.length).toBeGreaterThan(0);
    const xai = presets.find((p) => p.id === PROVIDER_XAI_PRESET.id);
    expect(xai).toMatchObject({
      id: PROVIDER_XAI_PRESET.id,
      oauthLabel: PROVIDER_XAI_PRESET.oauthLabel,
    });
    expect(presets.some((p) => p.auth === 'api_key')).toBe(true);
    expect(presets.some((p) => p.auth === 'oauth')).toBe(true);

    const s = bootServer();
    const deps = { db: s.db, box: s.secretBox };
    const teamId = s.team.id;

    expect(readProviderOrder(s.db, teamId)).toBeNull();
    expect(writeProviderOrder(s.db, teamId, ['openai', 'anthropic'])).toEqual([
      'openai',
      'anthropic',
    ]);
    expect(readProviderOrder(s.db, teamId)).toEqual(['openai', 'anthropic']);

    expect(listProviders(deps, teamId)).toEqual([]);
    const now = Date.now();
    s.db
      .insert(provider)
      .values({
        id: 'prov-1',
        teamId,
        kind: 'custom',
        providerId: 'openai-custom',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-responses',
        authHeader: true,
        compat: {},
        apiKeyCipher: s.secretBox.seal('sk-test'),
        models: [{ id: 'gpt-5', name: 'GPT-5' }],
        createdBy: 'owner',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const rows = s.db.select().from(provider).where(eq(provider.teamId, teamId)).all();
    expect(listProviders(deps, teamId)).toHaveLength(1);

    const liveEnvelope = getProvidersEnvelope(deps, teamId);
    expect(liveEnvelope.providers).toHaveLength(1);
    expect(liveEnvelope.order).toEqual(['openai', 'anthropic']);
    expect(liveEnvelope.presets.length).toBe(presets.length);

    const snapEnvelope = getProvidersEnvelope(deps, teamId, {
      providers: rows,
      providerOrder: ['anthropic'],
    });
    expect(snapEnvelope.providers).toHaveLength(1);
    expect(snapEnvelope.order).toEqual(['anthropic']);
  });

  test('formats task and in-server thinking choices with and without resolvesTo', () => {
    expect(asTask({ levels: ['low', 'high'] })).toEqual({ thinkingLevels: ['low', 'high'] });
    expect(asTask({ levels: ['low', 'high'], resolvesTo: 'high' })).toEqual({
      thinkingLevels: ['low', 'high'],
      thinkingDefault: 'high',
    });
    expect(asInServer({ levels: ['off', 'high'] })).toEqual({
      inServerThinkingLevels: ['off', 'high'],
    });
    expect(asInServer({ levels: ['off', 'high'], resolvesTo: 'high' })).toEqual({
      inServerThinkingLevels: ['off', 'high'],
      inServerThinkingDefault: 'high',
    });
  });

  test('lists active team machines and claude-code sources', () => {
    const s = bootServer();
    const teamId = s.team.id;

    const mLegacy = insertMachine(s, {
      name: 'mac-legacy',
      claudeCodeReport: {
        installed: true,
        hostname: 'mac-legacy.local',
        customBackend: true,
        bin: { path: '/usr/local/bin/claude', version: '2.1.0' },
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      },
    });
    insertMachine(s, {
      name: 'mac-runtime',
      claudeCodeReport: {
        installed: true,
        hostname: 'mac-runtime.local',
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      },
      capabilities: {
        mcpServers: [],
        skills: [],
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            authState: 'logged_in',
            installable: true,
            probedAt: 1,
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        ],
      },
    });
    const mRetired = insertMachine(s, { name: 'mac-retired' });
    s.db.update(machine).set({ retiredAt: Date.now() }).where(eq(machine.id, mRetired)).run();

    const active = listActiveTeamMachines(s.db, teamId);
    expect(active.map((m) => m.id)).not.toContain(mRetired);

    const sources = listClaudeCodeSources(s.db, teamId);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      runtime: 'claude-code',
      installed: true,
      hostname: 'mac-legacy.local',
      machineId: mLegacy,
      version: '2.1.0',
    });
  });

  test('lists devin, antigravity, acp, and catalog oar harness sources', () => {
    const s = bootServer();
    const teamId = s.team.id;

    const mId = insertMachine(s, {
      name: 'dev-box',
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: {
          installed: true,
          version: '1.2.3',
          models: [
            { id: '', name: 'Empty' },
            { id: 'swe-1.5', name: 'SWE 1.5' },
            { id: 'swe-1.5', name: 'SWE 1.5 Dup' },
          ],
        },
        antigravity: {
          installed: true,
          models: [
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro Dup' },
          ],
        },
        acp: {
          agents: [
            { id: 'down-agent', name: 'Down', status: 'unavailable', error: 'not installed' },
            { id: 'no-models', name: 'No Models', status: 'available', models: [] },
            {
              id: 'with-models',
              name: 'With Models',
              status: 'available',
              models: [
                { id: 'm1', name: 'Model 1' },
                { id: 'm1', name: 'Model 1 Dup' },
              ],
            },
          ],
        },
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            authState: 'logged_in',
            installable: true,
            probedAt: 1,
            version: '2.0.0',
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
          {
            runtime: 'codex',
            installState: 'available',
            authState: 'logged_out',
            installable: true,
            probedAt: 1,
            reason: 'sign in required',
            models: [
              { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
              {
                id: 'custom-fast-alias',
                name: 'Custom Fast Alias',
                supportsFastMode: true,
                thinkingUnknown: true,
              },
              { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
            ],
          },
          {
            runtime: 'kimi',
            installState: 'not_found',
            authState: 'unknown',
            installable: true,
            probedAt: 1,
            models: [],
          },
          {
            runtime: 'pi',
            installState: 'available',
            authState: 'logged_in',
            installable: true,
            probedAt: 1,
            models: [{ id: 'pi-1', name: 'Pi 1' }],
          },
        ],
      },
    });

    const devin = listDevinSources(s.db, teamId);
    expect(devin).toHaveLength(1);
    expect(devin[0]).toMatchObject({ runtime: 'devin', version: '1.2.3', machineId: mId });
    expect(devin[0]?.models.map((m) => m.id)).not.toContain('');

    const ag = listAntigravitySources(s.db, teamId);
    expect(ag).toHaveLength(1);
    expect(ag[0]?.models).toHaveLength(1);
    expect(ag[0]?.models[0]).toMatchObject({ id: 'gemini-2.5-pro', slot: 'builtin' });

    const acp = listAcpSources(s.db, teamId);
    expect(acp).toHaveLength(2);
    expect(acp.map((a) => a.providerLabel)).toEqual(['No Models', 'With Models']);
    expect(acp[0]?.models[0]).toEqual({ id: 'default', name: 'No Models' });
    expect(acp[1]?.models).toHaveLength(1);

    const catalogAll = listCatalogOarHarnessSources(s.db, teamId, new Set());
    const claudeEntry = catalogAll.find((c) => c.runtime === 'claude-code');
    const codexEntry = catalogAll.find((c) => c.runtime === 'codex');
    expect(claudeEntry?.auth).toEqual({ state: 'logged-in' });
    expect(codexEntry?.auth).toEqual({ state: 'not-logged-in', reason: 'sign in required' });
    expect(
      codexEntry?.models.find((m) => m.id === 'gpt-5-codex')?.supportsFastMode,
    ).toBeUndefined();
    expect(codexEntry?.models.find((m) => m.id === 'custom-fast-alias')).toMatchObject({
      supportsFastMode: true,
      thinkingUnknown: true,
    });
    expect(codexEntry?.models.find((m) => m.id === 'gpt-6.1-sol')?.supportsFastMode).toBe(true);
    expect(catalogAll.some((c) => c.provider === 'kimi')).toBe(false);
    expect(catalogAll.some((c) => c.provider === 'pi')).toBe(false);

    const deduped = listCatalogOarHarnessSources(s.db, teamId, new Set([`${mId}:claude-code`]));
    expect(deduped.some((c) => c.runtime === 'claude-code')).toBe(false);
  });
});
