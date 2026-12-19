import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type SkillRecord, skillRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { writeSkillSource } from '../src/services/integrations/skill-source-store.js';
import { bootServer, req } from './helpers.js';

const roots: string[] = [];
function makeRoot(): string {
  const root = makeTestTempDir('cairn-skill-updates-');
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function skillMd(name: string, description: string, body = '步骤\n'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n${body}`;
}

function blobSha(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);

function upstream(
  commits: Record<string, Record<string, string>>,
  head: { sha: string },
  onFileFetch?: () => void,
) {
  return async (url: string | URL): Promise<Response> => {
    const u = String(url);
    if (/\/repos\/acme\/skills$/.test(u)) {
      return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
    }
    if (/\/repos\/acme\/skills\/commits\/main$/.test(u)) {
      return new Response(head.sha, { status: 200 });
    }
    const tree = /\/repos\/acme\/skills\/git\/trees\/([0-9a-f]{40})\?recursive=1$/.exec(u);
    if (tree) {
      const files = commits[tree[1] ?? ''] ?? {};
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [
            { path: 'README.md', type: 'blob', size: 5, sha: blobSha('repo\n') },
            ...Object.entries(files).map(([path, content]) => ({
              path: `skills/pdf/${path}`,
              type: 'blob',
              size: Buffer.byteLength(content),
              sha: blobSha(content),
            })),
          ],
        }),
        { status: 200 },
      );
    }
    const raw = /\/repos\/acme\/skills\/contents\/skills\/pdf\/(.+)\?ref=([0-9a-f]{40})$/.exec(u);
    if (raw) {
      onFileFetch?.();
      const content = commits[raw[2] ?? '']?.[decodeURIComponent(raw[1] ?? '')];
      return content === undefined
        ? new Response('', { status: 404 })
        : new Response(content, { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };
}

async function listed(s: ReturnType<typeof bootServer>, id: string): Promise<SkillRecord> {
  const res = await req(s.app, 'GET', `/api/skills?teamId=${s.team.id}`);
  const list = (await res.json()) as unknown[];
  const found = list.map((r) => skillRecordSchema.parse(r)).find((r) => r.id === id);
  if (found === undefined) throw new Error(`skill ${id} not listed`);
  return found;
}

async function checkUpdates(s: ReturnType<typeof bootServer>): Promise<number> {
  const stored = JSON.parse(readFileSync(s.skillSourcesPath, 'utf8')) as {
    sources: Record<string, { latest?: { checkedAt: number } }>;
  };
  for (const source of Object.values(stored.sources)) {
    if (source.latest !== undefined) source.latest.checkedAt = 0;
  }
  writeFileSync(s.skillSourcesPath, JSON.stringify(stored));
  const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/check-updates`, {});
  return res.status;
}

describe('skills imported from GitHub track their upstream version', () => {
  test('the source is shown pinned to the imported commit, an upstream change becomes 有更新, an unrelated repo commit does not, and updating clears it', async () => {
    const v1 = { 'SKILL.md': skillMd('pdf', 'PDF 技能') };
    const v2 = { 'SKILL.md': skillMd('pdf', 'PDF 技能', '新步骤\n') };
    const head = { sha: COMMIT_A };
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 'skill-sources.json'),
      skillImportFetch: upstream({ [COMMIT_A]: v1, [COMMIT_B]: v1, [COMMIT_C]: v2 }, head),
    });
    try {
      const imported = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/skills/tree/main/skills/pdf',
      });
      expect(imported.status).toBe(201);
      expect((await listed(s, 'pdf')).source).toEqual({
        kind: 'github',
        repo: 'acme/skills',
        commit: COMMIT_A,
        url: `https://github.com/acme/skills/tree/${COMMIT_A}/skills/pdf`,
        updateAvailable: false,
        modified: false,
        localChangesUnknown: false,
      });

      head.sha = COMMIT_B;
      expect(await checkUpdates(s)).toBe(200);
      expect((await listed(s, 'pdf')).source).toMatchObject({
        commit: COMMIT_B,
        updateAvailable: false,
      });

      head.sha = COMMIT_C;
      expect(await checkUpdates(s)).toBe(200);
      expect((await listed(s, 'pdf')).source).toMatchObject({
        commit: COMMIT_B,
        updateAvailable: true,
        modified: false,
      });

      const refreshed = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/pdf/refresh`, {});
      expect(refreshed.status).toBe(200);
      expect(readFileSync(join(s.skillsDir, 'pdf', 'SKILL.md'), 'utf8')).toContain('新步骤');
      expect((await listed(s, 'pdf')).source).toMatchObject({
        commit: COMMIT_C,
        updateAvailable: false,
        modified: false,
      });
    } finally {
      s.dispose();
    }
  });
});

describe('content hashes follow the bytes upstream serves', () => {
  test('a file with a byte-order mark does not raise a false update when the branch moves without changing the skill', async () => {
    const files = { 'SKILL.md': skillMd('pdf', 'PDF 技能'), 'notes.txt': '\uFEFFhello\n' };
    const head = { sha: COMMIT_A };
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 'skill-sources.json'),
      skillImportFetch: upstream({ [COMMIT_A]: files, [COMMIT_B]: files }, head),
    });
    try {
      const imported = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/skills/tree/main/skills/pdf',
      });
      expect(imported.status).toBe(201);
      head.sha = COMMIT_B;
      expect(await checkUpdates(s)).toBe(200);
      expect((await listed(s, 'pdf')).source).toMatchObject({
        commit: COMMIT_B,
        updateAvailable: false,
      });
    } finally {
      s.dispose();
    }
  });
});

describe('a skill changed after import is not silently overwritten', () => {
  test('an edit that lands while the update is downloading is refused, not overwritten', async () => {
    const v1 = { 'SKILL.md': skillMd('pdf', 'PDF 技能') };
    const v2 = { 'SKILL.md': skillMd('pdf', 'PDF 技能', '新步骤\n') };
    const head = { sha: COMMIT_A };
    const learned = skillMd('pdf', 'PDF 技能', '后台学到的一步\n');
    let editDuringFetch = false;
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 'skill-sources.json'),
      skillImportFetch: upstream({ [COMMIT_A]: v1, [COMMIT_C]: v2 }, head, () => {
        if (!editDuringFetch) return;
        editDuringFetch = false;
        writeFileSync(join(s.skillsDir, 'pdf', 'SKILL.md'), learned);
      }),
    });
    try {
      const imported = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/skills/tree/main/skills/pdf',
      });
      expect(imported.status).toBe(201);
      head.sha = COMMIT_C;
      editDuringFetch = true;
      const refused = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/pdf/refresh`, {});
      expect(refused.status).toBe(409);
      expect(readFileSync(join(s.skillsDir, 'pdf', 'SKILL.md'), 'utf8')).toBe(learned);
    } finally {
      s.dispose();
    }
  });

  test('an edited imported skill shows 已修改, refresh refuses without replaceModified, and overwrites only with it', async () => {
    const source = makeRoot();
    writeFileSync(join(source, 'SKILL.md'), skillMd('notes', '笔记技能'));
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 'skill-sources.json'),
    });
    try {
      const imported = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(imported.status).toBe(201);
      expect((await listed(s, 'notes')).source).toEqual({
        kind: 'localPath',
        updateAvailable: false,
        modified: false,
        localChangesUnknown: false,
      });

      const edited = skillMd('notes', '笔记技能', '我自己加的一步\n');
      const put = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/notes`, {
        name: 'notes',
        description: '笔记技能',
        files: [{ path: 'SKILL.md', content: edited }],
      });
      expect(put.status).toBe(200);
      writeFileSync(join(source, 'SKILL.md'), skillMd('notes', '笔记技能', '上游新版\n'));
      expect(await checkUpdates(s)).toBe(200);
      expect((await listed(s, 'notes')).source).toMatchObject({
        updateAvailable: true,
        modified: true,
      });

      const refused = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/notes/refresh`, {});
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code?: string }).code).toBe('skill_modified');
      expect(readFileSync(join(s.skillsDir, 'notes', 'SKILL.md'), 'utf8')).toBe(edited);

      const replaced = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/notes/refresh`, {
        replaceModified: true,
      });
      expect(replaced.status).toBe(200);
      expect(readFileSync(join(s.skillsDir, 'notes', 'SKILL.md'), 'utf8')).toContain('上游新版');
      expect((await listed(s, 'notes')).source).toMatchObject({
        updateAvailable: false,
        modified: false,
      });
    } finally {
      s.dispose();
    }
  });

  test('an import recorded before version tracking is not marked modified, shows its update, and only updates with an explicit overwrite', async () => {
    const source = makeRoot();
    writeFileSync(join(source, 'SKILL.md'), skillMd('legacy', '旧导入'));
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const installed = join(skillsDir, 'legacy', 'SKILL.md');
    mkdirSync(dirname(installed), { recursive: true });
    writeFileSync(installed, skillMd('legacy', '旧导入', '本地改过\n'));
    const s = bootServer({ skillsDir, skillSourcesPath });
    try {
      await writeSkillSource(skillSourcesPath, {
        skillId: 'legacy',
        kind: 'localPath',
        ref: source,
        importedAt: 1,
        refreshedAt: null,
        teamId: s.team.id,
      });
      expect((await listed(s, 'legacy')).source).toEqual({
        kind: 'localPath',
        updateAvailable: false,
        modified: false,
        localChangesUnknown: true,
      });
      expect(await checkUpdates(s)).toBe(200);
      expect((await listed(s, 'legacy')).source).toMatchObject({
        updateAvailable: true,
        modified: false,
        localChangesUnknown: true,
      });

      const refused = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/legacy/refresh`, {});
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code?: string }).code).toBe('skill_modified');
      expect(readFileSync(installed, 'utf8')).toContain('本地改过');

      const replaced = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/legacy/refresh`, {
        replaceModified: true,
      });
      expect(replaced.status).toBe(200);
      expect(readFileSync(installed, 'utf8')).not.toContain('本地改过');
      expect((await listed(s, 'legacy')).source).toEqual({
        kind: 'localPath',
        updateAvailable: false,
        modified: false,
        localChangesUnknown: false,
      });
    } finally {
      s.dispose();
    }
  });
});
