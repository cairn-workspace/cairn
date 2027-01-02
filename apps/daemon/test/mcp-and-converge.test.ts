import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { discoverLocalSkillsAndMcp } from '../src/sync/mcp-and-converge.js';

const tempDirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('skills-mcp-sync/mcp-and-converge', () => {
  test('discovers project .agents/skills as shared and separate .claude/skills as claude without dropping either', async () => {
    const homeDir = makeDir('cairn-mc-home-');
    const projectDir = makeDir('cairn-mc-proj-');

    mkdirSync(join(projectDir, '.agents', 'skills', 'deslopify'), { recursive: true });
    writeFileSync(
      join(projectDir, '.agents', 'skills', 'deslopify', 'SKILL.md'),
      '---\nname: deslopify\ndescription: Simplify code\n---\n# deslopify\n',
      'utf8',
    );
    mkdirSync(join(projectDir, '.claude', 'skills', 'claude-only'), { recursive: true });
    writeFileSync(
      join(projectDir, '.claude', 'skills', 'claude-only', 'SKILL.md'),
      '---\nname: claude-only\ndescription: Claude specific skill\n---\n# claude-only\n',
      'utf8',
    );

    const report = await discoverLocalSkillsAndMcp({
      homeDir,
      projectDir,
      harnesses: ['claude', 'antigravity'],
    });
    const deslopify = report.skills.filter((s) => s.name === 'deslopify');
    const claudeOnly = report.skills.filter((s) => s.name === 'claude-only');

    expect(deslopify).toHaveLength(1);
    expect(deslopify[0]).toMatchObject({ harness: 'shared', scope: 'project' });
    expect(claudeOnly).toHaveLength(1);
    expect(claudeOnly[0]).toMatchObject({ harness: 'claude', scope: 'project' });
  });

  test('deduplicates project .claude/skills symlink pointing to .agents/skills', async () => {
    const homeDir = makeDir('cairn-mc-sym-home-');
    const projectDir = makeDir('cairn-mc-sym-proj-');

    mkdirSync(join(projectDir, '.agents', 'skills', 'deslopify'), { recursive: true });
    writeFileSync(
      join(projectDir, '.agents', 'skills', 'deslopify', 'SKILL.md'),
      '---\nname: deslopify\ndescription: Simplify code\n---\n# deslopify\n',
      'utf8',
    );
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    symlinkSync(join(projectDir, '.agents', 'skills'), join(projectDir, '.claude', 'skills'));

    const report = await discoverLocalSkillsAndMcp({
      homeDir,
      projectDir,
      harnesses: ['claude', 'antigravity'],
    });
    const deslopify = report.skills.filter((s) => s.name === 'deslopify');

    expect(deslopify).toHaveLength(1);
    expect(deslopify[0]).toMatchObject({ harness: 'shared', scope: 'project' });
  });
});
