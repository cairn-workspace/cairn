import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import { importSkillFromGit } from '../src/services/integrations/skill-import/operations.js';
import { refreshSkill, skillImportOptsOf } from '../src/services/integrations/skill-import.js';
import {
  readSkillSource,
  writeSkillSource,
} from '../src/services/integrations/skill-source-store.js';
import {
  createLocalSkill,
  hashSkillDir,
  updateLocalSkill,
  verifySkillIntegrity,
} from '../src/services/integrations/skills.js';
import { discoverAgentSkills } from '../src/services/integrations/skills-discovery.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  s?.dispose();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function skillMd(name: string, body = '1. Step one.\n'): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}`;
}

describe('W2-C skills discovery, SHA-256 guard, shallow git import & skill-creator', () => {
  test('discovers .agents/skills and ~/.claude/skills with cairn > project > shared priority', () => {
    const root = makeTempDir('cairn-skill-discover-');
    const cairnDir = join(root, 'cairn-skills');
    const workspaceDir = join(root, 'workspace');
    const projectAgents = join(workspaceDir, '.agents', 'skills');
    const sharedAgents = join(root, 'home', '.agents', 'skills');
    const sharedClaude = join(root, 'home', '.claude', 'skills');

    mkdirSync(join(cairnDir, 'alpha'), { recursive: true });
    writeFileSync(join(cairnDir, 'alpha', 'SKILL.md'), skillMd('alpha', 'from cairn'));

    mkdirSync(join(projectAgents, 'alpha'), { recursive: true });
    writeFileSync(join(projectAgents, 'alpha', 'SKILL.md'), skillMd('alpha', 'from project'));
    mkdirSync(join(projectAgents, 'beta'), { recursive: true });
    writeFileSync(join(projectAgents, 'beta', 'SKILL.md'), skillMd('beta', 'from project'));

    mkdirSync(join(sharedAgents, 'gamma'), { recursive: true });
    writeFileSync(join(sharedAgents, 'gamma', 'SKILL.md'), skillMd('gamma', 'from shared agents'));

    mkdirSync(join(sharedClaude, 'delta'), { recursive: true });
    writeFileSync(join(sharedClaude, 'delta', 'SKILL.md'), skillMd('delta', 'from claude'));

    const found = discoverAgentSkills({
      skillsDir: cairnDir,
      workspaceDir,
      sharedRoots: [sharedAgents, sharedClaude],
    });

    expect(found.map((x) => `${x.id}:${x.origin}:${x.writable}`)).toEqual([
      'alpha:cairn:true',
      'beta:project:false',
      'delta:shared:false',
      'gamma:shared:false',
    ]);
  });

  test('SHA-256 tamper protection leaves user-edited skills Left alone', async () => {
    s = bootServer();
    createLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        teamId: s.team.id,
        actor: { type: 'member', id: s.user.id },
      },
      {
        name: 'deploy-check',
        description: 'deploy-check description',
        files: [{ path: 'SKILL.md', content: skillMd('deploy-check', 'original body') }],
      },
    );
    const skillDir = join(s.skillsDir, 'deploy-check');
    const initialSha = hashSkillDir(skillDir);
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'deploy-check',
      kind: 'localPath',
      ref: '/tmp/origin',
      importedAt: Date.now(),
      refreshedAt: null,
      teamId: s.team.id,
      sourceHash: initialSha,
      installedHash: initialSha,
    });

    expect(verifySkillIntegrity(skillDir, initialSha).status).toBe('intact');

    // User edits SKILL.md on disk
    writeFileSync(join(skillDir, 'SKILL.md'), skillMd('deploy-check', 'user customized body'));
    const check = verifySkillIntegrity(skillDir, initialSha);
    expect(check.intact).toBe(false);
    expect(check.status).toBe('Left alone');

    // Agent cannot overwrite a user-edited skill
    expect(() =>
      updateLocalSkill(
        {
          db: s.db,
          skillsDir: s.skillsDir,
          teamId: s.team.id,
          actor: { type: 'agent', id: 'chief' },
          skillSourcesPath: s.skillSourcesPath,
        },
        'deploy-check',
        {
          name: 'deploy-check',
          description: 'deploy-check description',
          files: [{ path: 'SKILL.md', content: skillMd('deploy-check', 'agent overwrite') }],
        },
      ),
    ).toThrow(/Left alone/);
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('user customized body');
  });

  test('shallow git import clones --depth 1, records SHA-256, and protects local edits on refresh', async () => {
    s = bootServer();
    const repoWork = makeTempDir('cairn-skill-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoWork });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoWork });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoWork });
    mkdirSync(join(repoWork, 'skills', 'git-helper'), { recursive: true });
    writeFileSync(
      join(repoWork, 'skills', 'git-helper', 'SKILL.md'),
      skillMd('git-helper', 'v1 from git'),
    );
    execFileSync('git', ['add', '.'], { cwd: repoWork });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoWork });

    const created = await importSkillFromGit(skillImportOptsOf(s.ctx, s.team.id), {
      repoUrl: repoWork,
      skillPath: 'skills/git-helper',
      ref: 'main',
    });
    expect(created.id).toBe('git-helper');

    const source = readSkillSource(s.skillSourcesPath, 'git-helper');
    expect(source?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source?.installedHash).toMatch(/^[0-9a-f]{64}$/);

    // User modifies the imported skill locally -> refreshSkill refuses without replaceModified
    writeFileSync(
      join(s.skillsDir, 'git-helper', 'SKILL.md'),
      skillMd('git-helper', 'local user edit'),
    );
    await expect(refreshSkill(skillImportOptsOf(s.ctx, s.team.id), 'git-helper')).rejects.toThrow(
      HttpError,
    );
  });

  test('foreground user-invoked skill-creator is recognized and writable by member', () => {
    s = bootServer();
    const created = createLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        teamId: s.team.id,
        actor: { type: 'member', id: s.user.id },
      },
      {
        name: 'skill-creator',
        description: 'skill-creator description',
        files: [{ path: 'SKILL.md', content: skillMd('skill-creator', 'interactive guide') }],
      },
    );
    expect(created.id).toBe('skill-creator');
  });
});
