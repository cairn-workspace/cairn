import { describe, expect, it } from 'vitest';
import {
  classifyAcpAuthState,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  normalizeConfigOptions,
  parseAgentInfo,
  parseCapabilitiesSummary,
  resolveRequestedEffortValue,
} from '../src/acp/catalog-normalize.js';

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
