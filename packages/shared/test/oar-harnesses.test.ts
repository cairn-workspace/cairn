import { describe, expect, it } from 'vitest';
import {
  acpPlatformKey,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  oarRuntimeModelSchema,
  toHarnessRuntime,
} from '../src/contracts/oar-harnesses.js';

describe('OAR_HARNESS_CATALOG s245 runtimes', () => {
  it('registers built-in muse and 5 community runtimes with expected flags', () => {
    expect(OAR_HARNESS_CATALOG.muse).toEqual({
      id: 'muse',
      label: 'Muse Code',
      cliCommand: 'muse',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: ['AGENTS.md'],
      mcpLoadingTier: 'eager_needs_search',
    });

    const communityCases = [
      {
        id: 'bub',
        label: 'Bub',
        cliCommand: 'bub',
        credentialStorage: 'api_key_pool',
        nativeInstructionFiles: [],
      },
      {
        id: 'minimax-code',
        label: 'MiniMax Code',
        cliCommand: 'mcode',
        credentialStorage: 'api_key_pool',
        nativeInstructionFiles: [],
      },
      {
        id: 'fx',
        label: 'fx',
        cliCommand: 'fx',
        credentialStorage: 'api_key_pool',
        nativeInstructionFiles: [],
      },
      {
        id: 'vibe',
        label: 'Mistral Vibe',
        cliCommand: 'vibe-acp',
        credentialStorage: 'directory_isolated',
        nativeInstructionFiles: ['AGENTS.md'],
      },
      {
        id: 'oi',
        label: 'oi',
        cliCommand: 'oi',
        credentialStorage: 'api_key_pool',
        nativeInstructionFiles: [],
      },
    ] as const;

    for (const expected of communityCases) {
      expect(OAR_HARNESS_CATALOG[expected.id]).toEqual({
        id: expected.id,
        label: expected.label,
        cliCommand: expected.cliCommand,
        executionEnvironment: 'host-local',
        isolatesConfigDir: false,
        supportsModelSelection: true,
        credentialStorage: expected.credentialStorage,
        community: true,
        nativeInstructionFiles: expected.nativeInstructionFiles,
        mcpLoadingTier: 'eager_needs_search',
      });
    }

    const managedIds = OAR_MANAGED_HARNESSES.map((entry) => entry.id);
    for (const id of ['muse', 'bub', 'minimax-code', 'fx', 'vibe', 'oi'] as const) {
      expect(managedIds).toContain(id);
    }
  });
});

describe('OAR runtime model rows', () => {
  it('keep the mark of an effort menu the runner could not read', () => {
    expect(
      oarRuntimeModelSchema.parse({ id: 'glm-5.4', name: 'GLM-5.4', thinkingUnknown: true })
        .thinkingUnknown,
    ).toBe(true);
  });
});

describe('acpPlatformKey', () => {
  it('defaults to the running host platform and arch, and maps explicit values', () => {
    const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    const archDesc = Object.getOwnPropertyDescriptor(process, 'arch');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
      expect(acpPlatformKey()).toBe('darwin-aarch64');
    } finally {
      if (platformDesc) Object.defineProperty(process, 'platform', platformDesc);
      if (archDesc) Object.defineProperty(process, 'arch', archDesc);
    }
    expect(acpPlatformKey('darwin', 'arm64')).toBe('darwin-aarch64');
    expect(acpPlatformKey('win32', 'x64')).toBe('windows-x86_64');
    expect(acpPlatformKey('linux', 'arm64')).toBe('linux-aarch64');
  });
});

describe('toHarnessRuntime', () => {
  it('maps P1 coding plan and CLI binary aliases to canonical harness runtimes', () => {
    expect(toHarnessRuntime('kimi-coding')).toBe('kimi');
    expect(toHarnessRuntime('qwen-token-plan')).toBe('qwen');
    expect(toHarnessRuntime('qwen-token-plan-cn')).toBe('qwen');
    expect(toHarnessRuntime('qwen-token-plan-individual')).toBe('qwen');
    expect(toHarnessRuntime('mcode')).toBe('minimax-code');
    expect(toHarnessRuntime('qodercli')).toBe('qoder');
    expect(toHarnessRuntime('droid')).toBe('factory');
    expect(toHarnessRuntime('unknown-harness')).toBeNull();
  });
});
