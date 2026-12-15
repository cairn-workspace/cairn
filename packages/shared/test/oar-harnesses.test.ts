import { describe, expect, it } from 'vitest';
import { OAR_HARNESS_CATALOG, OAR_MANAGED_HARNESSES } from '../src/oar-harnesses.js';

describe('OAR_HARNESS_CATALOG s245 runtimes', () => {
  it('registers built-in muse and 5 community runtimes with expected flags', () => {
    expect(OAR_HARNESS_CATALOG.muse).toEqual({
      id: 'muse',
      label: 'Muse Code',
      cliCommand: 'muse',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      nativeInstructionFiles: ['AGENTS.md'],
    });

    const communityCases = [
      { id: 'bub', label: 'Bub', cliCommand: 'bub', nativeInstructionFiles: [] },
      {
        id: 'minimax-code',
        label: 'MiniMax Code',
        cliCommand: 'mcode',
        nativeInstructionFiles: [],
      },
      { id: 'fx', label: 'fx', cliCommand: 'fx', nativeInstructionFiles: [] },
      {
        id: 'vibe',
        label: 'Mistral Vibe',
        cliCommand: 'vibe-acp',
        nativeInstructionFiles: ['AGENTS.md'],
      },
      { id: 'oi', label: 'oi', cliCommand: 'oi', nativeInstructionFiles: [] },
    ] as const;

    for (const expected of communityCases) {
      expect(OAR_HARNESS_CATALOG[expected.id]).toEqual({
        id: expected.id,
        label: expected.label,
        cliCommand: expected.cliCommand,
        executionEnvironment: 'host-local',
        isolatesConfigDir: false,
        supportsModelSelection: true,
        community: true,
        nativeInstructionFiles: expected.nativeInstructionFiles,
      });
    }

    const managedIds = OAR_MANAGED_HARNESSES.map((entry) => entry.id);
    for (const id of ['muse', 'bub', 'minimax-code', 'fx', 'vibe', 'oi'] as const) {
      expect(managedIds).toContain(id);
    }
  });
});
