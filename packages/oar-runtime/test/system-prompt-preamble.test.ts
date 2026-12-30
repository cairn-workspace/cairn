import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AvailableInstallation,
  formatGlobalInstructionBackfillPrompt,
  harnessLoadsNativeGlobalInstructions,
  loadGlobalInstructionBackfillPrompt,
  MAX_GLOBAL_INSTRUCTION_CHARS,
  OAR_HARNESS_CONFIG_LOCATIONS,
  type OarRuntimeClient,
  type OarRuntimeSession,
  openOarRuntimeSession,
  resetSystemPromptPreambleStateForTests,
  type SessionOptions,
  UnsupportedOptionError,
} from '../src/index.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/bin/true',
  version: '1.0.0',
};

function makeFakeSession(id: string) {
  const prompts: string[] = [];
  const session: OarRuntimeSession = {
    id,
    rawEvents() {
      return () => {};
    },
    async prompt(input: string) {
      prompts.push(input);
      return { kind: 'accepted' };
    },
    async deliver(input: string) {
      prompts.push(input);
      return { landed: 'prompted', inputId: 'fake-input', result: { kind: 'accepted' } };
    },
    async abort() {
      return { kind: 'accepted' };
    },
    async dispose() {},
  };
  return { session, prompts };
}

function makeDroppingClient(
  nextSession: (options: SessionOptions) => OarRuntimeSession,
): OarRuntimeClient {
  return {
    async probeInstallation() {
      return INSTALLATION;
    },
    async openSession(_inst, options) {
      if (options.appendSystemPrompt !== undefined && options.appendSystemPrompt.trim() !== '') {
        throw new UnsupportedOptionError(
          'appendSystemPrompt',
          'ACP v1 has no native appendSystemPrompt channel',
        );
      }
      return nextSession(options);
    },
  };
}

describe('single-source SystemPromptPreamble and global instructions backfill (#8169)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    resetSystemPromptPreambleStateForTests();
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('injects dropped appendSystemPrompt once on turn 1, skips follow-up turns and resume, and re-injects on new compaction epoch', async () => {
    const s1 = makeFakeSession('native-epoch-1');
    const s1Resumed = makeFakeSession('native-epoch-1');
    const s2 = makeFakeSession('native-epoch-2');
    const queue = [s1.session, s1Resumed.session, s2.session];
    const client = makeDroppingClient(() => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected openSession');
      return next;
    });

    const drops: unknown[] = [];
    const opened1 = await openOarRuntimeSession(
      client,
      INSTALLATION,
      { cwd: '/tmp', appendSystemPrompt: 'RULE: ALWAYS INCLUDE TOKEN-ALPHA' },
      (parts) => drops.push(...parts),
    );
    expect(drops.length).toBe(1);

    await opened1.prompt('First user task');
    await opened1.prompt('Follow-up turn');
    expect(s1.prompts).toHaveLength(2);
    expect(s1.prompts[0]).toContain('<system_instructions>');
    expect(s1.prompts[0]).toContain('RULE: ALWAYS INCLUDE TOKEN-ALPHA');
    expect(s1.prompts[0]).toContain('First user task');
    expect(s1.prompts[1]).toBe('Follow-up turn');

    const resumed = await openOarRuntimeSession(
      client,
      INSTALLATION,
      {
        cwd: '/tmp',
        resume: 'native-epoch-1',
        appendSystemPrompt: 'RULE: ALWAYS INCLUDE TOKEN-ALPHA',
      },
      () => {},
    );
    await resumed.prompt('Resumed turn');
    expect(s1Resumed.prompts).toEqual(['Resumed turn']);

    const epoch2 = await openOarRuntimeSession(
      client,
      INSTALLATION,
      { cwd: '/tmp', appendSystemPrompt: 'RULE: ALWAYS INCLUDE TOKEN-ALPHA' },
      () => {},
    );
    await epoch2.prompt('Post-compaction turn');
    expect(s2.prompts).toHaveLength(1);
    expect(s2.prompts[0]).toContain('<system_instructions>');
    expect(s2.prompts[0]).toContain('RULE: ALWAYS INCLUDE TOKEN-ALPHA');
    expect(s2.prompts[0]).toContain('Post-compaction turn');
  });

  it('does not inject an empty wrapper when appendSystemPrompt is whitespace-only', async () => {
    const s1 = makeFakeSession('native-empty');
    const client: OarRuntimeClient = {
      async probeInstallation() {
        return INSTALLATION;
      },
      async openSession(_inst, options) {
        if (options.appendSystemPrompt !== undefined) {
          throw new UnsupportedOptionError('appendSystemPrompt', 'unsupported');
        }
        return s1.session;
      },
    };
    const opened = await openOarRuntimeSession(
      client,
      INSTALLATION,
      { cwd: '/tmp', appendSystemPrompt: '   \n\t  ' },
      () => {},
    );
    await opened.prompt('Plain prompt');
    expect(s1.prompts).toEqual(['Plain prompt']);
  });

  it('retires fake ~/.cairn/acp/AGENTS.md projection and backfills ~/.agents/AGENTS.md with hash dedupe and budget cap', () => {
    expect(OAR_HARNESS_CONFIG_LOCATIONS.acp.globalInstructionPaths).toEqual([]);
    expect(harnessLoadsNativeGlobalInstructions('acp')).toBe(false);
    expect(harnessLoadsNativeGlobalInstructions('claude')).toBe(true);
    expect(harnessLoadsNativeGlobalInstructions('codex')).toBe(true);

    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-8169-home-'));
    const repoDir = mkdtempSync(join(tmpdir(), 'cairn-8169-repo-'));
    dirs.push(homeDir, repoDir);

    expect(
      loadGlobalInstructionBackfillPrompt('acp', { homeDir, repoRoot: repoDir }),
    ).toMatchObject({
      prompt: null,
      skippedReason: 'empty',
    });

    mkdirSync(join(homeDir, '.agents'), { recursive: true });
    writeFileSync(
      join(homeDir, '.agents', 'AGENTS.md'),
      'Always respond with CODE-8169.\n',
      'utf-8',
    );

    expect(
      loadGlobalInstructionBackfillPrompt('claude', { homeDir, repoRoot: repoDir }),
    ).toMatchObject({
      prompt: null,
      skippedReason: 'native',
    });

    const acpRes = loadGlobalInstructionBackfillPrompt('acp', { homeDir, repoRoot: repoDir });
    expect(acpRes.skippedReason).toBeNull();
    expect(acpRes.prompt).toContain('## Global Instructions (~/.agents/AGENTS.md)');
    expect(acpRes.prompt).toContain('Always respond with CODE-8169.');

    writeFileSync(join(repoDir, 'AGENTS.md'), 'Always respond with CODE-8169.\n', 'utf-8');
    const deduped = loadGlobalInstructionBackfillPrompt('acp', { homeDir, repoRoot: repoDir });
    expect(deduped.prompt).toBeNull();
    expect(deduped.skippedReason).toBe('duplicate_of_repo');

    const oversized = 'X'.repeat(MAX_GLOBAL_INSTRUCTION_CHARS + 500);
    const capped = formatGlobalInstructionBackfillPrompt('acp', oversized);
    expect(capped.prompt).not.toBeNull();
    expect(capped.prompt?.endsWith('…(truncated)')).toBe(true);
    expect(capped.prompt?.length ?? 0).toBeLessThan(MAX_GLOBAL_INSTRUCTION_CHARS + 200);
  });
});
