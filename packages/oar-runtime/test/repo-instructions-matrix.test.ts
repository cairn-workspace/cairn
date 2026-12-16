import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  REPO_INSTRUCTION_FILENAMES,
} from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatRepoInstructionBackfillPrompt,
  inspectRepoInstructionFiles,
  loadRepoInstructionBackfillPrompt,
  selectBackfillRepoInstructionFiles,
} from '../src/repo-instructions.js';

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-repo-instr-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('24-harness repo instruction native-skip vs conditional-backfill matrix (s266)', () => {
  it('declares nativeInstructionFiles on every single managed harness in OAR_HARNESS_CATALOG', () => {
    expect(OAR_MANAGED_HARNESSES).toHaveLength(24);
    for (const descriptor of OAR_MANAGED_HARNESSES) {
      expect(Array.isArray(descriptor.nativeInstructionFiles)).toBe(true);
      for (const file of descriptor.nativeInstructionFiles) {
        expect(REPO_INSTRUCTION_FILENAMES).toContain(file);
      }
    }
    expect(OAR_HARNESS_CATALOG.claude.nativeInstructionFiles).toEqual(['CLAUDE.md']);
    expect(OAR_HARNESS_CATALOG.codex.nativeInstructionFiles).toEqual(['AGENTS.md']);
    expect(OAR_HARNESS_CATALOG.antigravity.nativeInstructionFiles).toContain('GEMINI.md');
  });

  it.each(OAR_MANAGED_HARNESSES.map((d) => [d.id, d.nativeInstructionFiles]))(
    'harness %s skips native files and backfills only non-native repo instruction files',
    (runtimeId, nativeFiles) => {
      const repo = makeRepo();
      writeFileSync(join(repo, 'AGENTS.md'), '# Agents Rule\nAlways run tests.', 'utf-8');
      writeFileSync(join(repo, 'CLAUDE.md'), '# Claude Rule\nUse strict types.', 'utf-8');
      writeFileSync(join(repo, 'GEMINI.md'), '# Gemini Rule\nCheck dark mode.', 'utf-8');

      const result = loadRepoInstructionBackfillPrompt(runtimeId, repo);
      expect(result.detectedFiles).toEqual(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

      const nativeSet = new Set(nativeFiles);
      const expectedBackfill = REPO_INSTRUCTION_FILENAMES.filter((f) => !nativeSet.has(f));
      const expectedSkipped = REPO_INSTRUCTION_FILENAMES.filter((f) => nativeSet.has(f));

      expect(result.backfilledFiles).toEqual(expectedBackfill);
      expect(result.skippedNativeFiles).toEqual(expectedSkipped);

      if (expectedBackfill.length === 0) {
        expect(result.prompt).toBeNull();
      } else {
        expect(result.prompt).not.toBeNull();
        for (const file of expectedBackfill) {
          expect(result.prompt).toContain(`### ${file}`);
        }
        for (const file of expectedSkipped) {
          expect(result.prompt).not.toContain(`### ${file}`);
        }
      }
    },
  );

  it('reflects live repo AGENTS.md edits immediately on subsequent dispatch without stale snapshots', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'AGENTS.md'), 'RULE_V1: never force push', 'utf-8');

    const first = loadRepoInstructionBackfillPrompt('claude', repo);
    expect(first.backfilledFiles).toEqual(['AGENTS.md']);
    expect(first.prompt).toContain('RULE_V1: never force push');

    writeFileSync(join(repo, 'AGENTS.md'), 'RULE_V2: run biome check before push', 'utf-8');

    const second = loadRepoInstructionBackfillPrompt('claude', repo);
    expect(second.backfilledFiles).toEqual(['AGENTS.md']);
    expect(second.prompt).not.toContain('RULE_V1');
    expect(second.prompt).toContain('RULE_V2: run biome check before push');
  });

  it('deduplicates symlinked or identical CLAUDE.md and AGENTS.md to avoid duplicate token bloat', () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'AGENTS.md'), 'Shared repo rules for all harnesses.', 'utf-8');
    symlinkSync(join(repo, 'AGENTS.md'), join(repo, 'CLAUDE.md'));

    const claudeResult = loadRepoInstructionBackfillPrompt('claude', repo);
    expect(claudeResult.backfilledFiles).toEqual([]);
    expect(claudeResult.prompt).toBeNull();

    const codexResult = loadRepoInstructionBackfillPrompt('codex', repo);
    expect(codexResult.backfilledFiles).toEqual([]);
    expect(codexResult.prompt).toBeNull();

    const files = inspectRepoInstructionFiles(repo);
    expect(files[0]?.realPath).toBe(realpathSync(join(repo, 'AGENTS.md')));
    const cybionSelected = selectBackfillRepoInstructionFiles('cybion', files);
    expect(cybionSelected).toHaveLength(1);
    expect(cybionSelected[0]?.path).toBe('AGENTS.md');
  });

  it('deduplicates by realPath even when contents differ and handles exact truncation boundary and direct formatting', () => {
    const nativeSameRealPath = selectBackfillRepoInstructionFiles('claude', [
      { path: 'CLAUDE.md', content: 'Native rules', bytes: 12, realPath: '/shared/real' },
      { path: 'AGENTS.md', content: 'Different text', bytes: 14, realPath: '/shared/real' },
    ]);
    expect(nativeSameRealPath).toEqual([]);

    const nonNativeSameRealPath = selectBackfillRepoInstructionFiles('claude', [
      { path: 'AGENTS.md', content: 'First non-native', bytes: 16, realPath: '/dup/real' },
      { path: 'GEMINI.md', content: 'Second non-native', bytes: 17, realPath: '/dup/real' },
    ]);
    expect(nonNativeSameRealPath.map((f) => f.path)).toEqual(['AGENTS.md']);

    expect(
      formatRepoInstructionBackfillPrompt('claude', [
        { path: 'CLAUDE.md', content: 'Only native', bytes: 11 },
      ]),
    ).toBeNull();

    const exactLimit = 'x'.repeat(32_768);
    const exactPrompt = formatRepoInstructionBackfillPrompt('claude', [
      { path: 'AGENTS.md', content: exactLimit, bytes: 32_768 },
    ]);
    expect(exactPrompt).not.toBeNull();
    expect(exactPrompt).toContain(exactLimit);
    expect(exactPrompt).not.toContain('…(truncated)');

    const overLimit = 'y'.repeat(32_769);
    const truncatedPrompt = formatRepoInstructionBackfillPrompt('claude', [
      { path: 'AGENTS.md', content: overLimit, bytes: 32_769 },
    ]);
    expect(truncatedPrompt).toContain('…(truncated)');
  });
});
