import { acpReportSchema } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  classifyAcpAuthState,
  entryFromHandshake,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  normalizeConfigOptions,
  parseAgentInfo,
  parseCapabilitiesSummary,
  parseDoubaoModelListJson,
  resolveRequestedEffortValue,
} from '../src/harnesses/acp/catalog-normalize.js';
import { acpPresenceReport } from '../src/harnesses/acp/oar-client.js';
import { ACP_RPC_ERROR_CODE, AcpRequestRejectError } from '../src/harnesses/acp/process.js';
import { AcpOpenError } from '../src/harnesses/acp/wire-helpers.js';

describe('acp catalog-normalize', () => {
  it('normalizes flat and grouped select configOptions and locates model/thought options', () => {
    expect(normalizeConfigOptions(null)).toEqual([]);

    const options = normalizeConfigOptions([
      { id: 'broken' },
      {
        id: 'model',
        name: 'Fallback Model',
        type: 'select',
        options: [{ value: 'm1', name: 'Model 1' }],
      },
      {
        id: 'primary_model',
        name: 'Primary Model',
        type: 'select',
        category: 'model',
        currentValue: 'm2',
        options: [
          {
            label: 'Group A',
            options: [{ value: 'm2' }, { id: 'm3', name: 'Model 3' }, { value: '' }],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'none', name: 'Off' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'verbose',
        name: 'Verbose',
        type: 'boolean',
        options: [{ value: 'ignored' }],
      },
    ]);

    expect(options).toHaveLength(4);
    expect(findModelConfigOption(options)?.id).toBe('primary_model');
    expect(findModelConfigOption(options)?.choices).toEqual([
      { id: 'm2', name: 'm2' },
      { id: 'm3', name: 'Model 3' },
    ]);
    expect(findThoughtLevelConfigOption(options)?.id).toBe('reasoning_effort');
    expect(options[3]?.choices).toEqual([]);

    const effortOption = findThoughtLevelConfigOption(options);
    expect(effortOption).toBeDefined();
    if (effortOption) {
      expect(resolveRequestedEffortValue(effortOption, ' off ')).toBe('none');
      expect(resolveRequestedEffortValue(effortOption, ' high ')).toBe('high');
      const withExplicitOff = {
        ...effortOption,
        choices: [
          { id: 'off', name: 'Off' },
          { id: 'none', name: 'None' },
        ],
      };
      expect(resolveRequestedEffortValue(withExplicitOff, 'off')).toBe('off');
    }
  });

  it('parses Doubao model list JSON and normalizes thinking effort tokens', () => {
    expect(parseDoubaoModelListJson('not-json')).toEqual([]);
    expect(parseDoubaoModelListJson(JSON.stringify({ result: { type: 'other' } }))).toEqual([]);

    const parsed = parseDoubaoModelListJson(
      JSON.stringify({
        result: {
          type: 'model_list',
          models: [
            { id: '  ', name: 'Blank' },
            {
              id: 'doubao-seed-2.0',
              name: 'Doubao Seed 2.0',
              efforts: ['none', 'low', 'medium', 'high', 'invalid', 123],
              default_effort: 'NONE',
            },
            {
              id: 'doubao-lite',
              efforts: ['low', 'high'],
              default_effort: 'medium',
            },
            {
              id: 'doubao-default-only',
              efforts: [],
              default_effort: 'high',
            },
          ],
        },
      }),
    );

    expect(parsed).toEqual([
      {
        id: 'doubao-seed-2.0',
        name: 'Doubao Seed 2.0',
        thinkingLevels: ['off', 'low', 'medium', 'high'],
        thinkingDefault: 'off',
      },
      {
        id: 'doubao-lite',
        name: 'doubao-lite',
        thinkingLevels: ['low', 'high'],
      },
      {
        id: 'doubao-default-only',
        name: 'doubao-default-only',
        thinkingDefault: 'high',
      },
    ]);
  });

  it('parses capabilities, agent info, and builds catalog entry from handshake with model merging', () => {
    expect(parseCapabilitiesSummary({})).toEqual({
      loadSession: false,
      httpMcp: false,
      imagePrompt: false,
    });
    expect(parseAgentInfo({})).toBeNull();
    expect(parseAgentInfo({ agentInfo: { name: 'agent-only' } })).toBeNull();

    const agent = { id: 'doubao', name: 'Doubao', command: 'doubao', args: ['acp', 'serve'] };
    expect(() =>
      entryFromHandshake({
        agent,
        initialize: {},
        newSession: { sessionId: 's1' },
        accountModels: [],
        probedAt: 1000,
      }),
    ).toThrow(AcpOpenError);
    expect(() =>
      entryFromHandshake({
        agent,
        initialize: { protocolVersion: 1 },
        newSession: {},
        accountModels: [],
        probedAt: 1000,
      }),
    ).toThrow(AcpOpenError);

    const entry = entryFromHandshake({
      agent,
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: 'Doubao ACP', version: '1.2.3' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true },
        },
        authMethods: [{ id: 'oauth' }, { id: '' }, 'ignored'],
      },
      newSession: {
        sessionId: 'sess-1',
        modes: {
          currentModeId: 'code',
          availableModes: [
            { id: 'code', name: 'Code' },
            { id: 'empty-name', name: '' },
          ],
        },
        configOptions: [
          {
            id: 'thought_level',
            name: 'Thought',
            type: 'select',
            currentValue: 'medium',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
            ],
          },
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            options: [{ value: 'model-a', name: 'Model A' }],
          },
        ],
        models: {
          availableModels: [
            { modelId: 'model-a', name: 'Model A', free: true },
            { id: 'model-b', name: 'Model B' },
          ],
        },
      },
      accountModels: [{ id: 'model-a', name: 'Model A Account' }],
      probedAt: 1_700_000_000_000,
    });

    expect(entry.status).toBe('available');
    if (entry.status !== 'available') throw new Error('expected available');
    expect(entry.protocolVersion).toBe(1);
    expect(entry.agentInfo).toEqual({ name: 'Doubao ACP', version: '1.2.3' });
    expect(entry.capabilities).toEqual({ loadSession: true, httpMcp: true, imagePrompt: true });
    expect(entry.authMethods).toEqual(['oauth']);
    expect(entry.modes).toEqual({
      currentModeId: 'code',
      availableModes: [{ id: 'code', name: 'Code' }],
    });
    expect(entry.models).toEqual([
      { id: 'model-a', name: 'Model A Free', free: true },
      {
        id: 'model-b',
        name: 'Model B',
        thinkingLevels: ['low', 'medium'],
        thinkingDefault: 'medium',
      },
    ]);
  });

  it('classifies ACP authentication states across keychain, auth errors, RPC codes, and ENOENT', () => {
    expect(
      classifyAcpAuthState({
        error: new Error('SecKeychainCopyMatching failed'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('keychain_locked');

    expect(
      classifyAcpAuthState({
        error: new Error('failed'),
        stderrTail: '钥匙串访问被拒绝',
        sawInitialize: false,
        authMethodsCount: 0,
      }),
    ).toBe('keychain_locked');

    expect(
      classifyAcpAuthState({
        error: new Error('HTTP 401 unauthorized'),
        stderrTail: '',
        sawInitialize: false,
        authMethodsCount: 0,
      }),
    ).toBe('not_logged_in');

    expect(
      classifyAcpAuthState({
        error: new AcpRequestRejectError({
          code: ACP_RPC_ERROR_CODE.unanswerable,
          message: 'auth needed',
        }),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('not_logged_in');

    expect(
      classifyAcpAuthState({
        error: new Error('spawn doubao ENOENT'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBeUndefined();

    expect(
      classifyAcpAuthState({
        error: new Error('unexpected timeout'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('unknown');

    expect(
      classifyAcpAuthState({
        error: new Error('unexpected timeout'),
        stderrTail: '',
        sawInitialize: false,
        authMethodsCount: 1,
      }),
    ).toBeUndefined();
  });
});

describe('CodeBuddy session/new x0.00 credits free model normalization (#7721)', () => {
  it('marks hy4.1-flash (x0.00 credits) as free and keeps hy4.1-flash-paid (x0.03 credits) non-free', () => {
    const entry = entryFromHandshake({
      agent: { id: 'codebuddy', name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'] },
      initialize: { protocolVersion: 1, agentInfo: { name: 'CodeBuddy', version: '2.192.0' } },
      newSession: {
        sessionId: 'sess-cb-1',
        models: {
          availableModels: [
            {
              modelId: 'hy4.1-flash',
              name: 'Hy4.1 flash',
              description: 'x0.00 credits',
              _meta: {
                supportsImages: true,
                supportsReasoning: true,
                credits: 'x0.00 credits',
                maxInputTokens: 960000,
              },
            },
            {
              modelId: 'hy4.1-flash-paid',
              name: 'Hy4.1 flash',
              description: 'x0.03 credits',
              _meta: {
                supportsImages: true,
                supportsReasoning: true,
                credits: 'x0.03 credits',
                maxInputTokens: 960000,
              },
            },
          ],
        },
      },
      accountModels: [],
      probedAt: 1_700_000_000_000,
    });
    expect(entry.status).toBe('available');
    if (entry.status !== 'available') return;
    expect(entry.models).toEqual([
      { id: 'hy4.1-flash', name: 'Hy4.1 flash Free', free: true },
      { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash Paid' },
    ]);
    const report = acpReportSchema.parse(acpPresenceReport([entry]));
    expect(report.agents[0]?.status).toBe('available');
    if (report.agents[0]?.status === 'available') {
      expect(report.agents[0].models).toEqual([
        { id: 'hy4.1-flash', name: 'Hy4.1 flash Free', free: true },
        { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash Paid' },
      ]);
    }
  });
});
