import { describe, expect, test } from 'vitest';
import {
  type MachineCapabilities,
  mergeReportedCapabilities,
} from '../src/protocol/machine-capabilities.js';

const base: MachineCapabilities = {
  mcpServers: [],
  skills: [],
};

const fullPrevious: MachineCapabilities = {
  mcpServers: ['github'],
  skills: ['verify'],
  antigravity: {
    installed: true,
    version: '1.5.25',
    authenticated: true,
    source: 'local',
    models: [{ id: 'gemini-helium', name: 'Gemini Helium', thinkingLevels: ['low', 'high'] }],
  },
  codexLogin: { state: 'ok', expiresAt: 2_000_000 },
  devin: {
    installed: true,
    version: '2.1.0',
    models: [{ id: 'devin-1', name: 'Devin 1' }],
  },
  acp: {
    agents: [
      {
        id: 'doubao',
        name: 'Doubao',
        status: 'available',
        models: [{ id: 'seed-2', name: 'Seed 2' }],
      },
    ],
  },
  runtimes: [
    {
      runtime: 'antigravity',
      installState: 'available',
      version: '1.5.25',
      installable: true,
      authState: 'logged_in',
      models: [{ id: 'gemini-helium', name: 'Gemini Helium' }],
      probedAt: 1_000,
    },
  ],
};

describe('mergeReportedCapabilities preserves probed runtime fields on partial heartbeats', () => {
  test('preserves antigravity, codexLogin, devin, acp, and runtimes when omitted', () => {
    const merged = mergeReportedCapabilities(fullPrevious, base, 5_000);
    expect(merged.antigravity).toEqual(fullPrevious.antigravity);
    expect(merged.codexLogin).toEqual(fullPrevious.codexLogin);
    expect(merged.devin).toEqual(fullPrevious.devin);
    expect(merged.acp).toEqual(fullPrevious.acp);
    expect(merged.runtimes).toEqual(fullPrevious.runtimes);
  });

  test('preserves previous runtimes when partial heartbeat sends empty runtimes array', () => {
    const merged = mergeReportedCapabilities(fullPrevious, { ...base, runtimes: [] }, 5_000);
    expect(merged.runtimes).toEqual(fullPrevious.runtimes);
  });

  test('overwrites preserved fields when runner explicitly reports new probe results', () => {
    const updated: MachineCapabilities = {
      ...base,
      antigravity: { installed: true, version: '1.6.0', authenticated: false },
      codexLogin: { state: 'expired', expiresAt: 1_000 },
      devin: { installed: false },
      acp: { agents: [] },
      runtimes: [
        {
          runtime: 'codex',
          installState: 'available',
          version: '0.13.0',
          installable: true,
          authState: 'logged_out',
          probedAt: 9_000,
        },
      ],
    };
    const merged = mergeReportedCapabilities(fullPrevious, updated, 10_000);
    expect(merged.antigravity).toEqual(updated.antigravity);
    expect(merged.codexLogin).toEqual(updated.codexLogin);
    expect(merged.devin).toEqual(updated.devin);
    expect(merged.acp).toEqual(updated.acp);
    expect(merged.runtimes).toEqual(updated.runtimes);
  });

  test('handles null/undefined previous cleanly without inventing fields', () => {
    const merged = mergeReportedCapabilities(null, base, 5_000);
    expect(merged).toEqual(base);
  });
});
