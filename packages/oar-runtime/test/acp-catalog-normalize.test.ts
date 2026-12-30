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
  resolveRequestedEffortValue,
} from '../src/harnesses/acp/catalog-normalize.js';
import { acpPresenceReport } from '../src/harnesses/acp/oar-client.js';

describe('acp catalog-normalize', () => {
  it('normalizes config options and locates model and reasoning effort options', () => {
    const options = normalizeConfigOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'm1',
        options: [
          { value: 'm1', name: 'Model 1' },
          { value: 'm2', name: 'Model 2' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'none', name: 'None' },
          { value: 'high', name: 'High' },
        ],
      },
    ]);
    expect(options).toHaveLength(2);
    const modelOpt = findModelConfigOption(options);
    const effortOpt = findThoughtLevelConfigOption(options);
    expect(modelOpt?.id).toBe('model');
    if (!effortOpt) throw new Error('expected effort option');
    expect(effortOpt.id).toBe('reasoning_effort');
    expect(resolveRequestedEffortValue(effortOpt, 'off')).toBe('off');
    expect(resolveRequestedEffortValue(effortOpt, 'high')).toBe('high');
  });

  it('parses capabilities, agent info, and classifies auth states', () => {
    const caps = parseCapabilitiesSummary({
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        mcpCapabilities: { http: true, sse: false },
      },
    });
    expect(caps).toEqual({
      loadSession: true,
      imagePrompt: true,
      httpMcp: true,
    });
    expect(parseAgentInfo({ agentInfo: { name: 'demo', version: '1.2.3' } })).toEqual({
      name: 'demo',
      version: '1.2.3',
    });
    expect(
      classifyAcpAuthState({
        error: new Error('keychain locked'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('keychain_locked');
    expect(
      classifyAcpAuthState({
        error: new Error('login required'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('not_logged_in');
    expect(
      classifyAcpAuthState({
        error: new Error('unexpected handshake failure'),
        stderrTail: '',
        sawInitialize: true,
        authMethodsCount: 1,
      }),
    ).toBe('unknown');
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
