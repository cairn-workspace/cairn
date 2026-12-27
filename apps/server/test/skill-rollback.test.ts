import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { setSkillLocked } from '../src/services/integrations/skill-lifecycle.js';
import {
  createLocalSkill,
  listLocalSkillVersions,
  rollbackLocalSkill,
  scanLocalSkills,
  updateLocalSkill,
} from '../src/services/integrations/skills.js';
import { SKILL_HISTORY_DIR } from '../src/services/integrations/skills-crud.js';
import { bootServer, req, type TestServer } from './helpers.js';

const skillMd = (name: string, description: string, body = 'steps') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

describe('skill update snapshots and rollback', () => {
  test('updateLocalSkill snapshots prior version including executable script bits, and .history stays hidden from scanLocalSkills', () => {
    const s = bootServer();
    server = s;
    const actor = { type: 'member' as const, id: s.user.id };

    createLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      {
        name: 'my-flow',
        description: 'v1 desc',
        files: [
          { path: 'SKILL.md', content: skillMd('my-flow', 'v1 desc', 'v1 body') },
          { path: 'scripts/run.mjs', content: '#!/usr/bin/env node\nconsole.log("v1");\n' },
        ],
      },
    );
    const scriptPath = join(s.skillsDir, 'my-flow', 'scripts', 'run.mjs');
    if (process.platform !== 'win32') chmodSync(scriptPath, 0o755);

    updateLocalSkill({ db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor }, 'my-flow', {
      name: 'my-flow',
      description: 'v2 desc',
      files: [
        { path: 'SKILL.md', content: skillMd('my-flow', 'v2 desc', 'v2 body') },
        { path: 'scripts/run.mjs', content: '#!/usr/bin/env node\nconsole.log("v2");\n' },
        { path: 'scripts/extra.mjs', content: 'console.log("extra");\n' },
      ],
    });

    const listed = scanLocalSkills(s.skillsDir).map((sk) => sk.id);
    expect(listed).toContain('my-flow');
    expect(listed).not.toContain(SKILL_HISTORY_DIR);

    const versions = listLocalSkillVersions(s.skillsDir, 'my-flow');
    expect(versions).toHaveLength(1);
    const v1Id = versions[0]?.versionId ?? '';
    expect(versions[0]?.files.sort()).toEqual(['SKILL.md', 'scripts/run.mjs']);

    if (process.platform !== 'win32') {
      const snapScript = join(
        s.skillsDir,
        SKILL_HISTORY_DIR,
        'my-flow',
        v1Id,
        'scripts',
        'run.mjs',
      );
      expect((statSync(snapScript).mode & 0o111) !== 0).toBe(true);
    }
  });

  test('versions and rollback HTTP routes restore prior files, remove added files, and save a backup snapshot', async () => {
    const s = bootServer();
    server = s;
    const actor = { type: 'member' as const, id: s.user.id };

    createLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor },
      {
        name: 'daily-pr',
        description: 'v1',
        files: [
          { path: 'SKILL.md', content: skillMd('daily-pr', 'v1', 'original') },
          { path: 'scripts/check.mjs', content: 'console.log(1);\n' },
        ],
      },
    );
    updateLocalSkill({ db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor }, 'daily-pr', {
      name: 'daily-pr',
      description: 'v2 broken',
      files: [
        { path: 'SKILL.md', content: skillMd('daily-pr', 'v2 broken', 'broken') },
        { path: 'scripts/check.mjs', content: 'throw new Error("boom");\n' },
        { path: 'scripts/junk.mjs', content: 'junk\n' },
      ],
    });

    const versionsRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/skills/daily-pr/versions`);
    expect(versionsRes.status).toBe(200);
    const versionsBody = (await versionsRes.json()) as {
      skillId: string;
      versions: Array<{ versionId: string; files: string[] }>;
    };
    expect(versionsBody.skillId).toBe('daily-pr');
    expect(versionsBody.versions).toHaveLength(1);
    const v1 = versionsBody.versions[0]?.versionId ?? '';

    const rollbackRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/skills/daily-pr/rollback`,
      { body: {} },
    );
    expect(rollbackRes.status).toBe(200);
    const rolled = (await rollbackRes.json()) as {
      restoredVersionId: string;
      backupVersionId: string;
      description: string;
    };
    expect(rolled.restoredVersionId).toBe(v1);
    expect(rolled.description).toBe('v1');
    expect(readFileSync(join(s.skillsDir, 'daily-pr', 'scripts', 'check.mjs'), 'utf8')).toBe(
      'console.log(1);\n',
    );
    expect(existsSync(join(s.skillsDir, 'daily-pr', 'scripts', 'junk.mjs'))).toBe(false);

    // Backup snapshot was saved before restoring so rollback itself is reversible.
    const afterVersions = listLocalSkillVersions(s.skillsDir, 'daily-pr');
    expect(afterVersions.some((v) => v.versionId === rolled.backupVersionId)).toBe(true);
  });

  test('locked skill refuses agent rollback with 409', () => {
    const s = bootServer();
    server = s;
    const member = { type: 'member' as const, id: s.user.id };

    createLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor: member },
      {
        name: 'locked-flow',
        description: 'v1',
        files: [{ path: 'SKILL.md', content: skillMd('locked-flow', 'v1') }],
      },
    );
    updateLocalSkill(
      { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor: member },
      'locked-flow',
      {
        name: 'locked-flow',
        description: 'v2',
        files: [{ path: 'SKILL.md', content: skillMd('locked-flow', 'v2') }],
      },
    );
    setSkillLocked(s.db, s.skillsDir, 'locked-flow', true, Date.now());

    expect(() =>
      rollbackLocalSkill(
        {
          db: s.db,
          skillsDir: s.skillsDir,
          teamId: s.team.id,
          actor: { type: 'agent', id: 'coord' },
        },
        'locked-flow',
      ),
    ).toThrow(/locked/);
  });
});
