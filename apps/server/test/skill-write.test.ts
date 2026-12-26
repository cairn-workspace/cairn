import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_TOTAL_BYTES, skillRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { skillAudit } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

const roots: string[] = [];
function makeRoot(): string {
  const root = makeTestTempDir('cairn-skills-');
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n步骤…\n`;
}

type SkillTestFile = { path: string; content: string; executable?: boolean };

function createBody(
  name: string,
  description: string,
  extra: SkillTestFile[] = [],
): { name: string; description: string; files: SkillTestFile[] } {
  return {
    name,
    description,
    files: [{ path: 'SKILL.md', content: skillMd(name, description) }, ...extra],
  };
}

async function errorText(res: Response): Promise<string> {
  return ((await res.json()) as { error?: string }).error ?? '';
}

describe('the REST write surface (POST /api/skills + PUT teams/{id}/skills/{sid})', () => {
  test('C1: a normal create -> 201 record + written to disk + immediately visible on GET (no cache, rescanned)', async () => {
    const skillsDir = makeRoot();
    const s = bootServer({ skillsDir });
    try {
      const res = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('deploy', '部署流程', [{ path: 'scripts/run.sh', content: 'echo ok\n' }]),
      );
      expect(res.status).toBe(201);
      const record = skillRecordSchema.parse(await res.json());
      expect(record).toMatchObject({ id: 'deploy', name: 'deploy', description: '部署流程' });
      expect(readFileSync(join(skillsDir, 'deploy', 'SKILL.md'), 'utf8')).toBe(
        skillMd('deploy', '部署流程'),
      );
      expect(readFileSync(join(skillsDir, 'deploy', 'scripts/run.sh'), 'utf8')).toBe('echo ok\n');
      const list = (await (await req(s.app, 'GET', `/api/skills?teamId=${s.team.id}`)).json()) as {
        id: string;
      }[];
      expect(list.map((r) => r.id)).toEqual(['deploy']);
    } finally {
      s.dispose();
    }
  });

  test('V1: files without SKILL.md -> 400 naming it', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      const res = await req(s.app, 'POST', '/api/skills', {
        name: 'noskill',
        description: 'x',
        files: [{ path: 'README.md', content: 'no entry file' }],
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('SKILL.md');
    } finally {
      s.dispose();
    }
  });

  test('V2: frontmatter missing name / description -> 400 naming each', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      const noName = await req(s.app, 'POST', '/api/skills', {
        name: 'a',
        description: 'd',
        files: [{ path: 'SKILL.md', content: '---\ndescription: d\n---\nbody\n' }],
      });
      expect(noName.status).toBe(400);
      expect(await errorText(noName)).toContain('name');

      const noDesc = await req(s.app, 'POST', '/api/skills', {
        name: 'b',
        description: 'd',
        files: [{ path: 'SKILL.md', content: '---\nname: b\n---\nbody\n' }],
      });
      expect(noDesc.status).toBe(400);
      expect(await errorText(noDesc)).toContain('description');
    } finally {
      s.dispose();
    }
  });

  test('V3: the frontmatter and body declarations disagree -> 400 (frontmatter is the single source of truth)', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      const res = await req(s.app, 'POST', '/api/skills', {
        name: 'body-name',
        description: 'body desc',
        files: [{ path: 'SKILL.md', content: skillMd('fm-name', 'fm desc') }],
      });
      expect(res.status).toBe(400);
      const text = await errorText(res);
      expect(text).toContain('frontmatter');
      expect(text).toContain('fm-name');
    } finally {
      s.dispose();
    }
  });

  test('V4: an illegal directory name (.., subpath, backslash, -x, empty, over 64 characters) -> 400', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      for (const name of ['..', 'a/b', 'a\\b', '-x', '', 'x'.repeat(65)]) {
        const res = await req(s.app, 'POST', '/api/skills', {
          name,
          description: 'd',
          files: [{ path: 'SKILL.md', content: `---\nname: ${name}\ndescription: d\n---\n` }],
        });
        expect(res.status, JSON.stringify(name)).toBe(400);
        expect(await errorText(res)).toContain('name');
      }
    } finally {
      s.dispose();
    }
  });

  test('V5/V6: one file over 512k / the total over MAX_SKILL_TOTAL_BYTES -> 400 naming the cap', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      const big = 'x'.repeat(MAX_SKILL_FILE_BYTES + 1);
      const perFile = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('big', 'd', [{ path: 'big.txt', content: big }]),
      );
      expect(perFile.status).toBe(400);
      const perFileError = await errorText(perFile);
      expect(perFileError).toContain('big.txt');
      expect(perFileError).toContain(`${MAX_SKILL_FILE_BYTES}`);

      const total = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('fat', 'd', [
          { path: 'a.txt', content: 'x'.repeat(420_000) },
          { path: 'b.txt', content: 'x'.repeat(420_000) },
          { path: 'c.txt', content: 'x'.repeat(420_000) },
          { path: 'd.txt', content: 'x'.repeat(420_000) },
          { path: 'e.txt', content: 'x'.repeat(420_000) },
        ]),
      );
      expect(total.status).toBe(400);
      const totalError = await errorText(total);
      expect(totalError).toContain('total');
      expect(totalError).toContain(`${MAX_SKILL_TOTAL_BYTES}`);
    } finally {
      s.dispose();
    }
  });

  test('V7/V8: path escape and duplicate paths -> 400 (validate everything before writing, no half-written state)', async () => {
    const skillsDir = makeRoot();
    const s = bootServer({ skillsDir });
    try {
      for (const path of ['../escape.txt', './x.md', 'a//b.txt', 'a/../b.txt', '/abs.txt']) {
        const res = await req(
          s.app,
          'POST',
          '/api/skills',
          createBody('guard', 'd', [{ path, content: 'x' }]),
        );
        expect(res.status, JSON.stringify(path)).toBe(400);
        expect(await errorText(res)).toContain('path');
      }
      const dup = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('dup', 'd', [
          { path: 'a.txt', content: 'x' },
          { path: 'a.txt', content: 'y' },
        ]),
      );
      expect(dup.status).toBe(400);
      expect(await errorText(dup)).toContain('a.txt');
      expect(existsSync(join(skillsDir, 'dup'))).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('C2/C3: the directory is taken -> 409; the same id in another directory -> 409 naming the source directory', async () => {
    const skillsDir = makeRoot();
    mkdirSync(join(skillsDir, 'busy'));
    mkdirSync(join(skillsDir, 'other'));
    writeFileSync(join(skillsDir, 'other', 'SKILL.md'), skillMd('clash', '既有技能'));
    const s = bootServer({ skillsDir });
    try {
      const busy = await req(s.app, 'POST', '/api/skills', createBody('busy', 'd'));
      expect(busy.status).toBe(409);
      expect(await errorText(busy)).toContain('busy');

      const clash = await req(s.app, 'POST', '/api/skills', createBody('clash', 'd'));
      expect(clash.status).toBe(409);
      expect(await errorText(clash)).toContain('other');
    } finally {
      s.dispose();
    }
  });

  test('U1: PUT an unknown id -> 404', async () => {
    const s = bootServer({ skillsDir: makeRoot() });
    try {
      const res = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/ghost`,
        createBody('ghost', 'd'),
      );
      expect(res.status).toBe(404);
    } finally {
      s.dispose();
    }
  });

  test('U2: the update overwrite semantics -- listed files overwrite, unlisted files stay -> 200', async () => {
    const skillsDir = makeRoot();
    const dir = join(skillsDir, 'pkg');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), skillMd('pkg', '旧描述'));
    writeFileSync(join(dir, 'note.txt'), '旧笔记');
    const s = bootServer({ skillsDir });
    try {
      const res = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/pkg`,
        createBody('pkg', '新描述', [{ path: 'extra.md', content: '新增\n' }]),
      );
      expect(res.status).toBe(200);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({
        id: 'pkg',
        description: '新描述',
      });
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(skillMd('pkg', '新描述'));
      expect(readFileSync(join(dir, 'extra.md'), 'utf8')).toBe('新增\n');
      expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('旧笔记');
    } finally {
      s.dispose();
    }
  });

  test('U3: the update write surface only writes inside this skill subdirectory (escape / target already a directory / through a symlink -> 400)', async () => {
    const skillsDir = makeRoot();
    const dir = join(skillsDir, 'victim');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), skillMd('victim', 'd'));
    mkdirSync(join(dir, 'already-dir'));
    const outside = join(skillsDir, 'outside-target');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, 'linked'));
    const s = bootServer({ skillsDir });
    try {
      const escapeReq = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/victim`,
        createBody('victim', 'd', [{ path: '../escape.txt', content: 'x' }]),
      );
      expect(escapeReq.status).toBe(400);

      const isDir = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/victim`,
        createBody('victim', 'd', [{ path: 'already-dir', content: 'x' }]),
      );
      expect(isDir.status).toBe(400);

      const throughLink = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/victim`,
        createBody('victim', 'd', [{ path: 'linked/x.txt', content: 'x' }]),
      );
      expect(throughLink.status).toBe(400);
      expect(existsSync(join(outside, 'x.txt'))).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('U4: renaming = new frontmatter in SKILL.md (the directory stays, the id follows the frontmatter); colliding with another id -> 409; renaming without SKILL.md -> 400', async () => {
    const skillsDir = makeRoot();
    const dir = join(skillsDir, 'old-name');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), skillMd('old-name', 'd'));
    mkdirSync(join(skillsDir, 'other'));
    writeFileSync(join(skillsDir, 'other', 'SKILL.md'), skillMd('taken', 'd'));
    const s = bootServer({ skillsDir });
    try {
      const renamed = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/old-name`,
        createBody('fresh-id', '新描述'),
      );
      expect(renamed.status).toBe(200);
      expect(skillRecordSchema.parse(await renamed.json())).toMatchObject({ id: 'fresh-id' });
      expect((await req(s.app, 'GET', `/api/teams/${s.team.id}/skills/old-name`)).status).toBe(404);
      expect((await req(s.app, 'GET', `/api/teams/${s.team.id}/skills/fresh-id`)).status).toBe(200);

      const collide = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/fresh-id`,
        createBody('taken', 'd'),
      );
      expect(collide.status).toBe(409);

      const noMd = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/fresh-id`, {
        name: 'another-id',
        description: '新描述',
        files: [{ path: 'a.txt', content: 'x' }],
      });
      expect(noMd.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('U5: an update without SKILL.md -- the declaration must match the current frontmatter, otherwise 400', async () => {
    const skillsDir = makeRoot();
    const dir = join(skillsDir, 'fixed');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), skillMd('fixed', '锁定描述'));
    const s = bootServer({ skillsDir });
    try {
      const wrongDesc = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/fixed`, {
        name: 'fixed',
        description: '别的描述',
        files: [{ path: 'a.txt', content: 'x' }],
      });
      expect(wrongDesc.status).toBe(400);
      expect(await errorText(wrongDesc)).toContain('SKILL.md');

      const ok = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/fixed`, {
        name: 'fixed',
        description: '锁定描述',
        files: [{ path: 'a.txt', content: 'x' }],
      });
      expect(ok.status).toBe(200);
    } finally {
      s.dispose();
    }
  });

  test('A1: both REST actions write an audit row each (actor member, all fields, bytes = the bytes written)', async () => {
    const skillsDir = makeRoot();
    const s = bootServer({ skillsDir });
    try {
      const created = createBody('audit', '审计面', [{ path: 'a.txt', content: '12345' }]);
      await req(s.app, 'POST', '/api/skills', created);
      await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/audit`, created);
      const rows = s.db.select().from(skillAudit).all();
      expect(rows).toHaveLength(2);
      type AuditRow = typeof skillAudit.$inferSelect;
      const [createRow, updateRow] = rows.sort((a, b) => a.createdAt - b.createdAt) as [
        AuditRow,
        AuditRow,
      ];
      const bytes = created.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
      for (const row of [createRow, updateRow]) {
        expect(row.skillId).toBe('audit');
        expect(row.actorType).toBe('member');
        expect(row.actorId).toBe(s.user.id);
        expect(row.bytes).toBe(bytes);
      }
      expect(createRow.action).toBe('create');
      expect(updateRow.action).toBe('update');
    } finally {
      s.dispose();
    }
  });

  test('D1: POST and PUT reject skill descriptions exceeding 1024 characters with 400 and accept the exact 1024-char boundary', async () => {
    const skillsDir = makeRoot();
    const s = bootServer({ skillsDir });
    try {
      const exactDesc = 'a'.repeat(1024);
      const tooLongDesc = 'a'.repeat(1025);

      const postTooLong = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('desc-limit-post', tooLongDesc),
      );
      expect(postTooLong.status).toBe(400);

      const postExact = await req(
        s.app,
        'POST',
        '/api/skills',
        createBody('desc-limit-post', exactDesc),
      );
      expect(postExact.status).toBe(201);
      expect(skillRecordSchema.parse(await postExact.json())).toMatchObject({
        id: 'desc-limit-post',
        description: exactDesc,
      });

      const putTooLong = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/desc-limit-post`,
        createBody('desc-limit-post', tooLongDesc),
      );
      expect(putTooLong.status).toBe(400);

      const putExact = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/skills/desc-limit-post`,
        createBody('desc-limit-post', exactDesc),
      );
      expect(putExact.status).toBe(200);
    } finally {
      s.dispose();
    }
  });

  test.skipIf(process.platform === 'win32')(
    'E1: explicit executable: true sets 0o755 on create and preserves it on PUT update',
    async () => {
      const skillsDir = makeRoot();
      const s = bootServer({ skillsDir });
      try {
        const created = await req(
          s.app,
          'POST',
          '/api/skills',
          createBody('exec-explicit', '显式可执行位', [
            { path: 'bin/tool', content: '#!/usr/bin/env sh\necho hi\n', executable: true },
          ]),
        );
        expect(created.status).toBe(201);
        expect(statSync(join(skillsDir, 'exec-explicit', 'bin/tool')).mode & 0o777).toBe(0o755);

        const updated = await req(
          s.app,
          'PUT',
          `/api/teams/${s.team.id}/skills/exec-explicit`,
          createBody('exec-explicit', '显式可执行位', [
            { path: 'bin/tool', content: 'echo updated\n', executable: true },
          ]),
        );
        expect(updated.status).toBe(200);
        expect(statSync(join(skillsDir, 'exec-explicit', 'bin/tool')).mode & 0o777).toBe(0o755);
      } finally {
        s.dispose();
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'E2: scripts/* and shebang files auto-chmod 0o755 when executable is omitted; docs stay 0o644',
    async () => {
      const skillsDir = makeRoot();
      const s = bootServer({ skillsDir });
      try {
        const created = await req(
          s.app,
          'POST',
          '/api/skills',
          createBody('exec-auto', '自动可执行位', [
            { path: 'scripts/clean.mjs', content: 'console.log("clean");\n' },
            { path: 'helpers/run', content: '#!/usr/bin/env bash\necho run\n' },
            { path: 'scripts/README.md', content: '# docs\n' },
          ]),
        );
        expect(created.status).toBe(201);
        expect(statSync(join(skillsDir, 'exec-auto', 'scripts/clean.mjs')).mode & 0o777).toBe(
          0o755,
        );
        expect(statSync(join(skillsDir, 'exec-auto', 'helpers/run')).mode & 0o777).toBe(0o755);
        expect(statSync(join(skillsDir, 'exec-auto', 'SKILL.md')).mode & 0o777).toBe(0o644);
        expect(statSync(join(skillsDir, 'exec-auto', 'scripts/README.md')).mode & 0o777).toBe(
          0o644,
        );
      } finally {
        s.dispose();
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'E3: explicit executable: false forces 0o644 on create and PUT update even for scripts with shebang',
    async () => {
      const skillsDir = makeRoot();
      const s = bootServer({ skillsDir });
      try {
        const created = await req(
          s.app,
          'POST',
          '/api/skills',
          createBody('exec-false', '显式关闭可执行位', [
            {
              path: 'scripts/helper.mjs',
              content: '#!/usr/bin/env node\nconsole.log("hi");\n',
              executable: false,
            },
            {
              path: 'scripts/toggle.mjs',
              content: '#!/usr/bin/env node\nconsole.log("on");\n',
            },
          ]),
        );
        expect(created.status).toBe(201);
        expect(statSync(join(skillsDir, 'exec-false', 'scripts/helper.mjs')).mode & 0o777).toBe(
          0o644,
        );
        expect(statSync(join(skillsDir, 'exec-false', 'scripts/toggle.mjs')).mode & 0o777).toBe(
          0o755,
        );

        const updated = await req(
          s.app,
          'PUT',
          `/api/teams/${s.team.id}/skills/exec-false`,
          createBody('exec-false', '显式关闭可执行位', [
            {
              path: 'scripts/toggle.mjs',
              content: '#!/usr/bin/env node\nconsole.log("off");\n',
              executable: false,
            },
          ]),
        );
        expect(updated.status).toBe(200);
        expect(statSync(join(skillsDir, 'exec-false', 'scripts/toggle.mjs')).mode & 0o777).toBe(
          0o644,
        );
      } finally {
        s.dispose();
      }
    },
  );
});
