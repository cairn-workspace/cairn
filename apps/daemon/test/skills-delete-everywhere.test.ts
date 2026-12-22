import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeSkillEntryInRoot } from '../src/skills-mcp-sync/skills-directory.js';
import { convergeSkillsAndMcp } from '../src/skills-mcp-sync.js';

const skill = {
  id: 'sk-host-notes',
  slug: 'host-notes',
  name: 'Host Notes',
  content: '# my own notes\n',
  enabled: true,
};
const HARNESSES = ['claude', 'codex', 'antigravity'] as const;

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-skill-everywhere-'));
  for (const harnessDir of ['.claude', '.codex', '.gemini']) {
    mkdirSync(join(dir, harnessDir), { recursive: true });
  }
  return dir;
}

function copies(homeDir: string): string[] {
  return [
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.gemini', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ]
    .map((parts) => join(homeDir, ...parts, 'host-notes'))
    .filter((path) => {
      try {
        lstatSync(path);
        return true;
      } catch {
        return false;
      }
    });
}

async function converge(homeDir: string, skills: (typeof skill)[]) {
  return convergeSkillsAndMcp({
    homeDir,
    machineId: 'machine-1',
    harnesses: [...HARNESSES],
    skills,
  });
}

describe('Cairn manages every skill and a delete removes it everywhere', () => {
  it('import takes over the real folder keeping its content; delete removes every copy; restore brings them all back', async () => {
    const homeDir = home();
    const own = join(homeDir, '.claude', 'skills', 'host-notes');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'SKILL.md'), '# my own notes\n', 'utf8');

    await converge(homeDir, [skill]);
    expect(lstatSync(own).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(own, 'SKILL.md'), 'utf8')).toBe('# my own notes\n');
    expect(copies(homeDir)).toHaveLength(5);

    await converge(homeDir, []);
    expect(copies(homeDir)).toEqual([]);

    await converge(homeDir, [skill]);
    expect(copies(homeDir)).toHaveLength(5);
    expect(readFileSync(join(own, 'SKILL.md'), 'utf8')).toBe('# my own notes\n');
  });

  it('a folder that differs from the synced skill is taken over and says so', async () => {
    const homeDir = home();
    const own = join(homeDir, '.claude', 'skills', 'host-notes');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'SKILL.md'), '# a different local version\n', 'utf8');

    const result = await converge(homeDir, [skill]);
    expect(lstatSync(own).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(own, 'SKILL.md'), 'utf8')).toBe('# my own notes\n');
    expect(result.warnings.join('\n')).toContain('本机副本已并入 Cairn');

    await converge(homeDir, []);
    expect(copies(homeDir)).toEqual([]);
  });

  it('a failed removal is retried on the next sync instead of being forgotten', async () => {
    const homeDir = home();
    await converge(homeDir, [skill]);
    const store = join(homeDir, '.agents', 'skills');
    chmodSync(store, 0o555);
    try {
      const failed = await converge(homeDir, []);
      expect(failed.warnings.join('\n')).toContain('host-notes');
    } finally {
      chmodSync(store, 0o755);
    }
    await converge(homeDir, []);
    expect(copies(homeDir)).toEqual([]);
  });

  it('computed deletes stay inside the skill root', () => {
    const homeDir = home();
    const root = join(homeDir, '.agents', 'skills');
    mkdirSync(root, { recursive: true });
    const outside = join(homeDir, 'outside');
    mkdirSync(join(outside, 'host-notes'), { recursive: true });
    writeFileSync(join(outside, 'host-notes', 'SKILL.md'), 'keep', 'utf8');

    for (const slug of ['..', '../outside/host-notes', 'a/b', '', '.']) {
      expect(() => removeSkillEntryInRoot(root, slug)).toThrow(/outside its skill root/);
    }
    expect(() => removeSkillEntryInRoot(join(root, '..', 'outside'), '..')).toThrow();
    expect(readFileSync(join(outside, 'host-notes', 'SKILL.md'), 'utf8')).toBe('keep');
  });
});
