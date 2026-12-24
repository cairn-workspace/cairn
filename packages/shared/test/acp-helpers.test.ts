import {
  ACP_AUTO_DETECT_PRESETS,
  ACP_PUBLIC_REGISTRY_PRESETS,
  acpAgentIdFromProvider,
  acpConfigSchema,
  acpProviderId,
  acpReportSchema,
  COORDINATOR_DEFAULT_REASONS,
  canonicalHarnessWireModel,
  DOUBAO_ACP_AGENT_ID,
  formatAcpWireModel,
  isAcpProviderId,
  isBackendRuntimeId,
  KIRO_ACP_AGENT_ID,
  MODEL_SOURCE_RUNTIME_LABELS,
  MODEL_SOURCE_RUNTIMES,
  OAR_HARNESS_CATALOG,
  parseAcpWireModel,
  RUNTIME_PARITY,
  toHarnessRuntime,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';

describe('shared ACP and Doubao preset helpers', () => {
  test('declares Doubao preset first in auto-detect and public registry presets', () => {
    expect(DOUBAO_ACP_AGENT_ID).toBe('doubao');
    expect(ACP_AUTO_DETECT_PRESETS.map((preset) => preset.id)).toContain('doubao');
    expect(ACP_AUTO_DETECT_PRESETS[0]).toMatchObject({
      id: 'doubao',
      command: 'doubao',
      args: ['acp', 'serve'],
    });
    expect(ACP_PUBLIC_REGISTRY_PRESETS.map((preset) => preset.id)).not.toContain('doubao');
    expect(KIRO_ACP_AGENT_ID).toBe('kiro');
    expect(ACP_AUTO_DETECT_PRESETS.map((preset) => preset.id)).toContain('kiro');
    expect(ACP_AUTO_DETECT_PRESETS.find((preset) => preset.id === 'kiro')).toMatchObject({
      id: 'kiro',
      command: 'kiro-cli',
      args: ['acp'],
    });
    expect(ACP_PUBLIC_REGISTRY_PRESETS.map((preset) => preset.id)).toContain('kiro');
    expect(acpProviderId('kiro')).toBe('acp:kiro');
    expect(toHarnessRuntime('acp:kiro')).toBe('acp');
    expect(OAR_HARNESS_CATALOG.acp.supportsModelSelection).toBe(true);
    expect(isBackendRuntimeId('doubao')).toBe(false);
  });

  test('normalizes acp:<agentId> providers and wire models uniformly', () => {
    expect(acpProviderId('doubao')).toBe('acp:doubao');
    expect(isAcpProviderId('acp:doubao')).toBe(true);
    expect(isAcpProviderId('acp')).toBe(false);
    expect(isAcpProviderId('acp:')).toBe(false);
    expect(isAcpProviderId('acp:doubao/model')).toBe(false);
    expect(acpAgentIdFromProvider('acp:doubao')).toBe('doubao');
    expect(acpAgentIdFromProvider('acp')).toBeNull();
    expect(toHarnessRuntime('acp:doubao')).toBe('acp');

    expect(formatAcpWireModel('doubao', 'seed-2.0')).toBe('doubao/seed-2.0');
    expect(formatAcpWireModel('doubao', 'doubao/seed-2.0')).toBe('doubao/seed-2.0');
    expect(formatAcpWireModel('doubao', 'default')).toBe('doubao');
    expect(formatAcpWireModel('doubao', 'doubao')).toBe('doubao');
    expect(formatAcpWireModel('doubao', null)).toBe('doubao');

    expect(parseAcpWireModel('acp:doubao/seed-2.0')).toEqual({
      agentId: 'doubao',
      modelId: 'seed-2.0',
    });
    expect(parseAcpWireModel('doubao/seed-2.0')).toEqual({
      agentId: 'doubao',
      modelId: 'seed-2.0',
    });
    expect(parseAcpWireModel('doubao')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('doubao/default')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('   ')).toBeNull();

    expect(canonicalHarnessWireModel('acp', 'seed-2.0', 'acp:doubao')).toBe('doubao/seed-2.0');
    expect(canonicalHarnessWireModel('acp', 'default', 'acp:doubao')).toBe('doubao');
  });

  test('extends model-source, runtime parity, coordinator default reasons, and ACP schemas', () => {
    expect(MODEL_SOURCE_RUNTIMES).toContain('acp');
    expect(MODEL_SOURCE_RUNTIME_LABELS.acp).toBe('ACP');
    expect(RUNTIME_PARITY.some((entry) => entry.id === 'acp')).toBe(true);
    expect(COORDINATOR_DEFAULT_REASONS).toContain('acp');

    const cfg = acpConfigSchema.parse({
      agents: [{ id: 'custom', name: 'Custom', command: 'custom-acp' }],
      disabledPresetIds: ['doubao'],
    });
    expect(cfg.disabledPresetIds).toEqual(['doubao']);

    const report = acpReportSchema.parse({
      agents: [
        {
          id: 'doubao',
          name: '豆包 (Doubao)',
          status: 'available',
          source: 'auto',
          version: '1.2.0',
          models: [
            {
              id: 'doubao-seed-2.0',
              name: 'Doubao Seed 2.0',
              thinkingLevels: ['low', 'medium', 'high'],
              thinkingDefault: 'medium',
            },
          ],
        },
        {
          id: 'claude-agent-acp',
          name: 'Claude Agent',
          status: 'unavailable',
          source: 'config',
          authState: 'not_logged_in',
          error: 'please sign in',
        },
      ],
    });
    expect(report.agents[0]?.status).toBe('available');
    expect(report.agents[1]?.status).toBe('unavailable');
  });
});
