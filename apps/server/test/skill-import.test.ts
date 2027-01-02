import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  MAX_SKILL_FILE_BYTES,
  skillGithubCandidatesResponseSchema,
  skillRecordSchema,
} from '@cairn/shared';
import type { Hono } from 'hono';
import { afterAll, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { skillAudit } from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import { readSkillSource, writeSkillSource } from '../src/integrations/skill-source-store.js';
import { bootServer, redeemTestPairing, req, type TestServer } from './helpers.js';

const roots: string[] = [];
function makeRoot(): string {
  const root = makeTestTempDir('cairn-skills-');
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function skillMd(name: string, description: string, body = '步骤…\n'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n${body}`;
}

async function errorText(res: Response): Promise<string> {
  return ((await res.json()) as { error?: string }).error ?? '';
}

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, opts.headers);
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

type GhHandlers = {
  repo?: (owner: string, repo: string) => { status: number; body: unknown };
  commit?: (owner: string, repo: string, ref: string) => { status: number; body: string };
  tree?: (owner: string, repo: string, ref: string) => { status: number; body: unknown };
  raw?: (
    owner: string,
    repo: string,
    ref: string,
    path: string,
  ) => { status: number; body: string };
  hang?: boolean;
};
function githubMock(
  handlers: GhHandlers,
): ((url: string | URL, init?: RequestInit) => Promise<Response>) & { calls: () => string[] } {
  const calls: string[] = [];
  const fn = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    calls.push(u);
    if (handlers.hang) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    const apiRepo = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(u);
    if (apiRepo) {
      const r = handlers.repo?.(apiRepo[1]!, apiRepo[2]!) ?? {
        status: 200,
        body: { default_branch: 'main' },
      };
      return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status }));
    }
    const apiCommit =
      /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/commits\/([^/?]+)$/.exec(u);
    if (apiCommit) {
      const r = handlers.commit?.(apiCommit[1]!, apiCommit[2]!, apiCommit[3]!) ?? {
        status: 200,
        body: 'c0ffee'.padEnd(40, '0'),
      };
      return Promise.resolve(new Response(r.body, { status: r.status }));
    }
    const apiTree =
      /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^/?]+)\?recursive=1$/.exec(
        u,
      );
    if (apiTree) {
      const r = handlers.tree?.(apiTree[1]!, apiTree[2]!, apiTree[3]!) ?? {
        status: 200,
        body: { truncated: false, tree: [] },
      };
      return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status }));
    }
    const raw =
      /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)\?ref=(.+)$/.exec(u);
    if (raw) {
      const r = handlers.raw?.(raw[1]!, raw[2]!, raw[4]!, raw[3]!) ?? { status: 404, body: '' };
      return Promise.resolve(new Response(r.body, { status: r.status }));
    }
    return Promise.resolve(new Response('unexpected url', { status: 500 }));
  };
  return Object.assign(fn, { calls: () => calls });
}

function makeSourceDir(files: Record<string, string>): string {
  const dir = makeRoot();
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
}

function treeBody(entries: { path: string; size?: number; type?: string }[]): {
  truncated: boolean;
  tree: { path: string; type: string; size: number; sha: string }[];
} {
  return {
    truncated: false,
    tree: entries.map((e) => ({
      path: e.path,
      type: e.type ?? 'blob',
      size: e.size ?? 10,
      sha: 'e5ace0f0',
    })),
  };
}

describe('POST /api/teams/{id}/skills/import (localPath)', () => {
  test('LP1: happy -> 201 record + written to disk (the frontmatter name is the directory name) + a source record + an audit row + visible in the list', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const source = makeSourceDir({
      'SKILL.md': skillMd('imported-skill', '导入的技能'),
      'scripts/run.sh': 'echo ok\n',
      'refs/note.md': '嵌套文件\n',
    });
    const s = bootServer({ skillsDir, skillSourcesPath });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(201);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({
        id: 'imported-skill',
        name: 'imported-skill',
        description: '导入的技能',
      });
      expect(readFileSync(join(skillsDir, 'imported-skill', 'SKILL.md'), 'utf8')).toBe(
        skillMd('imported-skill', '导入的技能'),
      );
      expect(readFileSync(join(skillsDir, 'imported-skill', 'scripts/run.sh'), 'utf8')).toBe(
        'echo ok\n',
      );
      expect(readFileSync(join(skillsDir, 'imported-skill', 'refs/note.md'), 'utf8')).toBe(
        '嵌套文件\n',
      );
      const stored = JSON.parse(readFileSync(skillSourcesPath, 'utf8')) as {
        sources: Record<string, { kind: string; ref: string; importedAt: number }>;
      };
      expect(stored.sources['imported-skill']).toMatchObject({
        kind: 'localPath',
        ref: realpathSync(source),
      });
      expect(stored.sources['imported-skill']!.importedAt).toBeGreaterThan(0);
      const rows = s.db.select().from(skillAudit).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        skillId: 'imported-skill',
        actorType: 'member',
        action: 'create',
      });
      const list = (await (await req(s.app, 'GET', `/api/skills?teamId=${s.team.id}`)).json()) as {
        id: string;
      }[];
      expect(list.map((r) => r.id)).toContain('imported-skill');
    } finally {
      s.dispose();
    }
  });

  test('LP2: the source directory has no SKILL.md -> 400 naming it', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({ 'README.md': '不是技能' });
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('SKILL.md');
    } finally {
      s.dispose();
    }
  });

  test('LP3: the path does not exist / points at a file -> 400', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const missing = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: '/no/such/dir',
      });
      expect(missing.status).toBe(400);
      const isFile = makeSourceDir({ 'SKILL.md': skillMd('x', 'd') });
      const notDir = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: join(isFile, 'SKILL.md'),
      });
      expect(notDir.status).toBe(400);
      expect(await errorText(notDir)).toContain('directory');
    } finally {
      s.dispose();
    }
  });

  test('LP4: the source is inside the skills root (after symlink resolution included) -> 400 (already managed by cairn)', async () => {
    const skillsDir = makeRoot();
    mkdirSync(join(skillsDir, 'already-here'));
    writeFileSync(join(skillsDir, 'already-here', 'SKILL.md'), skillMd('already-here', 'd'));
    const linkParent = makeRoot();
    symlinkSync(join(skillsDir, 'already-here'), join(linkParent, 'alias'));
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const direct = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: join(skillsDir, 'already-here'),
      });
      expect(direct.status).toBe(400);
      expect(await errorText(direct)).toContain('skills directory');

      const viaLink = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: join(linkParent, 'alias'),
      });
      expect(viaLink.status).toBe(400);
      expect(await errorText(viaLink)).toContain('skills directory');
    } finally {
      s.dispose();
    }
  });

  test('LP4b: a source that contains the skills root -> 400, nothing written', async () => {
    const parent = makeRoot();
    const skillsDir = join(parent, 'home', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(join(parent, 'SKILL.md'), skillMd('parent', 'd'));
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: parent,
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('contains the cairn skills directory');
      expect(readdirSync(skillsDir)).toEqual([]);
    } finally {
      s.dispose();
    }
  });

  test('LP4c: a localPath whose missing component is laundered by .. is refused — realpath runs before lexical normalization', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({ 'SKILL.md': skillMd('via-dotdot', 'd') });
      const sneaky = `${dirname(source)}/missing-component/../${basename(source)}`;
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: sneaky,
      });
      expect(res.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('LP4d: `~` expansion keeps a missing component visible to realpath -> 400, not laundered away', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({ 'SKILL.md': skillMd('via-tilde-dotdot', 'd') });
      const prevHome = process.env.HOME;
      process.env.HOME = dirname(source);
      try {
        const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
          localPath: `~/missing-component/../${basename(source)}`,
        });
        expect(res.status).toBe(400);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    } finally {
      s.dispose();
    }
  });

  test('LP5: one file exceeds MAX_SKILL_FILE_BYTES -> 400 naming the file and the cap', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({
        'SKILL.md': skillMd('big-src', 'd'),
        'big.txt': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1),
      });
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(400);
      const text = await errorText(res);
      expect(text).toContain('big.txt');
      expect(text).toContain(`${MAX_SKILL_FILE_BYTES}`);
    } finally {
      s.dispose();
    }
  });

  test('LP6: a non-utf8 binary file -> 400 naming it (the text-channel boundary, no silent drop)', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({ 'SKILL.md': skillMd('bin-src', 'd') });
      writeFileSync(join(source, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]));
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(400);
      const text = await errorText(res);
      expect(text).toContain('logo.png');
      expect(text).toContain('UTF-8');
    } finally {
      s.dispose();
    }
  });

  test('LP7: symlinked files are not packed (links are not followed, no smuggling)', async () => {
    const skillsDir = makeRoot();
    const secret = makeSourceDir({ 'secret.txt': '技能根外秘密\n' });
    const source = makeSourceDir({ 'SKILL.md': skillMd('linked', 'd') });
    symlinkSync(join(secret, 'secret.txt'), join(source, 'leak.txt'));
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(201);
      const names = readdirSync(join(skillsDir, 'linked'));
      expect(names.sort()).toEqual(['SKILL.md']);
    } finally {
      s.dispose();
    }
  });

  test('LP8: a read-only copy -- the source directory content and file set are unchanged byte for byte afterwards', async () => {
    const files = {
      'SKILL.md': skillMd('ro-src', '只读源'),
      'nested/a.txt': 'A\n',
      'nested/b.txt': 'B\n',
    };
    const source = makeSourceDir(files);
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, { localPath: source });
      const after = readdirSync(source, { recursive: true }).map(String).sort();
      expect(after).toEqual(['SKILL.md', 'nested', 'nested/a.txt', 'nested/b.txt']);
      for (const [rel, content] of Object.entries(files)) {
        expect(readFileSync(join(source, rel), 'utf8')).toBe(content);
      }
    } finally {
      s.dispose();
    }
  });

  test('LP9: frontmatter missing name -> 400 (frontmatter is the single source of truth)', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const source = makeSourceDir({ 'SKILL.md': '---\ndescription: 有描述无名\n---\n正文\n' });
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('name');
    } finally {
      s.dispose();
    }
  });

  test('LP10: the same-named directory is taken -> 409 (reusing the createLocalSkill gate)', async () => {
    const skillsDir = makeRoot();
    mkdirSync(join(skillsDir, 'busy-skill'));
    writeFileSync(join(skillsDir, 'busy-skill', 'SKILL.md'), skillMd('busy-skill', 'd'));
    const source = makeSourceDir({ 'SKILL.md': skillMd('busy-skill', 'd') });
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(409);
      expect(await errorText(res)).toContain('busy-skill');
    } finally {
      s.dispose();
    }
  });

  test('LP0: the body either-or constraint -- both missing / both given -> 400', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const neither = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {});
      expect(neither.status).toBe(400);
      const both = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: '/tmp/x',
        url: 'https://github.com/o/r',
      });
      expect(both.status).toBe(400);
      expect(await errorText(both)).toContain('exactly one');
    } finally {
      s.dispose();
    }
  });
});

describe('POST /api/teams/{id}/skills/import (url)', () => {
  test('U1: happy (subdirectory) -> 201 + written to disk + a source record (canonical URL with the ref)', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const fetch = githubMock({
      tree: () => ({
        status: 200,
        body: treeBody([
          { path: 'skills/pdf/SKILL.md', size: 60 },
          { path: 'skills/pdf/scripts/run.py', size: 20 },
          { path: 'skills/other/SKILL.md', size: 50 },
          { path: 'skills/other', type: 'tree' },
        ]),
      }),
      raw: (_o, _r, _ref, path) =>
        path === 'skills/pdf/SKILL.md'
          ? { status: 200, body: skillMd('pdf-skill', 'PDF 技能') }
          : path === 'skills/pdf/scripts/run.py'
            ? { status: 200, body: 'print("ok")\n' }
            : { status: 404, body: '' },
    });
    const s = bootServer({ skillsDir, skillSourcesPath, skillImportFetch: fetch });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/skills-repo/tree/main/skills/pdf',
      });
      expect(res.status).toBe(201);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({
        id: 'pdf-skill',
        description: 'PDF 技能',
      });
      expect(readFileSync(join(skillsDir, 'pdf-skill', 'SKILL.md'), 'utf8')).toContain('pdf-skill');
      expect(readFileSync(join(skillsDir, 'pdf-skill', 'scripts/run.py'), 'utf8')).toBe(
        'print("ok")\n',
      );
      expect(readdirSync(skillsDir)).toEqual(['pdf-skill']);
      const stored = JSON.parse(readFileSync(skillSourcesPath, 'utf8')) as {
        sources: Record<string, { kind: string; ref: string }>;
      };
      expect(stored.sources['pdf-skill']).toMatchObject({
        kind: 'github',
        ref: 'https://github.com/acme/skills-repo/tree/main/skills/pdf',
      });
    } finally {
      s.dispose();
    }
  });

  test('U1b: a root-directory repo (no tree segment, default branch resolved) -> 201', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        tree: () => ({ status: 200, body: treeBody([{ path: 'SKILL.md', size: 40 }]) }),
        raw: () => ({ status: 200, body: skillMd('root-skill', '根目录技能') }),
      }),
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/root-skill-repo',
      });
      expect(res.status).toBe(201);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({ id: 'root-skill' });
      expect(readFileSync(join(s.skillsDir, 'root-skill', 'SKILL.md'), 'utf8')).toContain(
        'root-skill',
      );
    } finally {
      s.dispose();
    }
  });

  test('U2: every SSRF rejection shape -> 400 with a clear error, zero outbound requests', async () => {
    const fetch = githubMock({});
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: fetch,
    });
    try {
      const cases: [string, string][] = [
        ['http://127.0.0.1/skills/pdf', '127.0.0.1'],
        ['https://127.0.0.1:8787/x', '127.0.0.1'],
        ['https://localhost/acme/repo', 'localhost'],
        ['https://10.1.2.3/acme/repo', '10.1.2.3'],
        ['https://192.168.1.5/acme/repo', '192.168.1.5'],
        ['https://172.16.0.1/acme/repo', '172.16.0.1'],
        ['https://169.254.169.254/latest/meta-data', '169.254.169.254'],
        ['https://[::1]/acme/repo', '::1'],
        ['https://[fe80::1]/acme/repo', 'fe80::1'],
      ];
      for (const [url, marker] of cases) {
        const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, { url });
        expect(res.status, url).toBe(400);
        const text = await errorText(res);
        expect(text, url).toContain(marker);
      }
      const http = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'http://github.com/acme/repo',
      });
      expect(http.status).toBe(400);
      expect(await errorText(http)).toContain('https');
      const otherHost = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://evil.example.com/acme/repo',
      });
      expect(otherHost.status).toBe(400);
      expect(await errorText(otherHost)).toContain('GitHub');
      expect(fetch.calls()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('U3: a blob URL / an incomplete path (no repo) -> 400', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({}),
    });
    try {
      const blob = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/repo/blob/main/skills/pdf/SKILL.md',
      });
      expect(blob.status).toBe(400);
      expect(await errorText(blob)).toContain('blob');

      const bare = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme',
      });
      expect(bare.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('U4: repo 404 -> 400 naming it; API 403/429 -> 502 (the source is temporarily unavailable)', async () => {
    const notFound = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        repo: () => ({ status: 404, body: { message: 'Not Found' } }),
      }),
    });
    try {
      const res = await req(notFound.app, 'POST', `/api/teams/${notFound.team.id}/skills/import`, {
        url: 'https://github.com/acme/gone',
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('acme/gone');
    } finally {
      notFound.dispose();
    }
    const rateLimited = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        repo: () => ({ status: 429, body: { message: 'rate limit' } }),
      }),
    });
    try {
      const res = await req(
        rateLimited.app,
        'POST',
        `/api/teams/${rateLimited.team.id}/skills/import`,
        { url: 'https://github.com/acme/rate' },
      );
      expect(res.status).toBe(502);
      expect(await errorText(res)).toContain('GitHub');
    } finally {
      rateLimited.dispose();
    }
  });

  test('U5: a truncated tree -> 400; the file count over the cap -> 400', async () => {
    const truncated = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        tree: () => ({ status: 200, body: { truncated: true, tree: [] } }),
      }),
    });
    try {
      const res = await req(
        truncated.app,
        'POST',
        `/api/teams/${truncated.team.id}/skills/import`,
        {
          url: 'https://github.com/acme/huge',
        },
      );
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('truncated');
    } finally {
      truncated.dispose();
    }
    const many: { path: string; size?: number }[] = [{ path: 'SKILL.md', size: 40 }];
    for (let i = 0; i < 300; i++) many.push({ path: `f${i}.txt`, size: 5 });
    const crowded = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({ tree: () => ({ status: 200, body: treeBody(many) }) }),
    });
    try {
      const res = await req(crowded.app, 'POST', `/api/teams/${crowded.team.id}/skills/import`, {
        url: 'https://github.com/acme/crowded',
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('files');
    } finally {
      crowded.dispose();
    }
  });

  test('U6: the tree declares an over-limit size -> 400 with zero raw requests (the precheck runs before fetching)', async () => {
    const fetch = githubMock({
      tree: () => ({
        status: 200,
        body: treeBody([
          { path: 'SKILL.md', size: 40 },
          { path: 'big.txt', size: MAX_SKILL_FILE_BYTES + 1 },
        ]),
      }),
    });
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: fetch,
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/big-files',
      });
      expect(res.status).toBe(400);
      const text = await errorText(res);
      expect(text).toContain('big.txt');
      expect(text).toContain(`${MAX_SKILL_FILE_BYTES}`);
      const rawCalls = fetch.calls().filter((u) => u.includes('/contents/'));
      expect(rawCalls).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('U7: raw 404 -> 400 naming the file', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        tree: () => ({
          status: 200,
          body: treeBody([
            { path: 'SKILL.md', size: 40 },
            { path: 'gone.txt', size: 5 },
          ]),
        }),
        raw: (_o, _r, _ref, path) =>
          path === 'SKILL.md'
            ? { status: 200, body: skillMd('partial', 'd') }
            : { status: 404, body: '' },
      }),
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/partial',
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('gone.txt');
    } finally {
      s.dispose();
    }
  });

  test('U8: a fetch timeout (a hanging fetch + a short injected timeout) -> an explicit 504', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({ hang: true }),
      skillImportTimeoutMs: 60,
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/slow-repo',
      });
      expect(res.status).toBe(504);
      expect(await errorText(res)).toContain('timed out');
    } finally {
      s.dispose();
    }
  });

  test('U9: a tree entry path escaping (../ form) -> 400, nothing written', async () => {
    const skillsDir = makeRoot();
    const s = bootServer({
      skillsDir,
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        tree: () => ({
          status: 200,
          body: treeBody([
            { path: 'SKILL.md', size: 40 },
            { path: '../escape.txt', size: 5 },
          ]),
        }),
        raw: () => ({ status: 200, body: 'x' }),
      }),
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/evil-tree',
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('escape.txt');
      expect(readdirSync(skillsDir)).toEqual([]);
    } finally {
      s.dispose();
    }
  });

  test('U10: illegal characters in owner/ref -> 400', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({}),
    });
    try {
      const badOwner = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme%20evil/repo',
      });
      expect(badOwner.status).toBe(400);

      const badRef = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/repo/tree/main%2f..%2fetc/skills',
      });
      expect(badRef.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('U11: URL imports pass the frontmatter gate too (missing name -> 400)', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
      skillImportFetch: githubMock({
        raw: () => ({ status: 200, body: '---\ndescription: 无名\n---\n' }),
      }),
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/nameless',
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('name');
    } finally {
      s.dispose();
    }
  });
});

describe('POST /api/teams/{id}/skills/{sid}/refresh', () => {
  async function importedWorld(files: Record<string, string>) {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const source = makeSourceDir(files);
    const s = bootServer({ skillsDir, skillSourcesPath });
    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
      localPath: source,
    });
    if (res.status !== 201) throw new Error(`import failed: ${res.status}`);
    return { s, skillsDir, skillSourcesPath, source };
  }

  test('R1: refresh after the source changed content -> 200, the id unchanged, updated on disk, an update audit row', async () => {
    const { s, skillsDir, source } = await importedWorld({
      'SKILL.md': skillMd('refresh-me', '旧描述'),
    });
    try {
      writeFileSync(join(source, 'SKILL.md'), skillMd('refresh-me', '新描述', '新正文\n'));
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/refresh-me/refresh`, {});
      expect(res.status).toBe(200);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({
        id: 'refresh-me',
        description: '新描述',
      });
      expect(readFileSync(join(skillsDir, 'refresh-me', 'SKILL.md'), 'utf8')).toContain('新描述');
      const rows = s.db.select().from(skillAudit).all();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ skillId: 'refresh-me', action: 'update' });
    } finally {
      s.dispose();
    }
  });

  test('R2: no source record (a hand-created skill) answers the same 404 as a missing skill', async () => {
    const skillsDir = makeRoot();
    mkdirSync(join(skillsDir, 'hand-made'));
    writeFileSync(join(skillsDir, 'hand-made', 'SKILL.md'), skillMd('hand-made', '手建'));
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/hand-made/refresh`, {});
      expect(res.status).toBe(404);
      expect(await errorText(res)).toBe('skill hand-made not found');
    } finally {
      s.dispose();
    }
  });

  test('R3: an unknown sid -> 404', async () => {
    const s = bootServer({ skillsDir: makeRoot(), skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/ghost/refresh`, {});
      expect(res.status).toBe(404);
    } finally {
      s.dispose();
    }
  });

  test('R4: the source identity drifted (frontmatter name changed) -> 409, the on-disk content untouched', async () => {
    const { s, skillsDir, source } = await importedWorld({
      'SKILL.md': skillMd('stable-id', '旧'),
    });
    try {
      writeFileSync(join(source, 'SKILL.md'), skillMd('renamed-id', '上游改名'));
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/stable-id/refresh`, {});
      expect(res.status).toBe(409);
      const text = await errorText(res);
      expect(text).toContain('stable-id');
      expect(text).toContain('renamed-id');
      expect(readFileSync(join(skillsDir, 'stable-id', 'SKILL.md'), 'utf8')).toContain('旧');
      expect(() => statSync(join(skillsDir, 'renamed-id'))).toThrow();
    } finally {
      s.dispose();
    }
  });

  test('R5: the localPath source directory is gone -> 400 naming it', async () => {
    const { s, source } = await importedWorld({ 'SKILL.md': skillMd('gone-src', 'd') });
    try {
      rmSync(source, { recursive: true });
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/gone-src/refresh`, {});
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('gone-src');
    } finally {
      s.dispose();
    }
  });

  test('R6: the overwrite semantics pinned -- the source dropped a file, the local copy keeps it (listed files overwrite, unlisted files stay)', async () => {
    const { s, skillsDir, source } = await importedWorld({
      'SKILL.md': skillMd('overwrite-law', 'd'),
      'keep.txt': '保留我\n',
    });
    try {
      rmSync(join(source, 'keep.txt'));
      const res = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/overwrite-law/refresh`,
        {},
      );
      expect(res.status).toBe(200);
      expect(readFileSync(join(skillsDir, 'overwrite-law', 'keep.txt'), 'utf8')).toBe('保留我\n');
    } finally {
      s.dispose();
    }
  });

  test('R7: source records survive a restart (a second boot on the same skillSourcesPath can refresh)', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const source = makeSourceDir({ 'SKILL.md': skillMd('persist-src', 'v1') });
    const first = bootServer({ skillsDir, skillSourcesPath });
    await req(first.app, 'POST', `/api/teams/${first.team.id}/skills/import`, {
      localPath: source,
    });
    first.dispose();
    const second = bootServer({ db: first.db, skillsDir, skillSourcesPath });
    try {
      writeFileSync(join(source, 'SKILL.md'), skillMd('persist-src', 'v2'));
      const res = await req(
        second.app,
        'POST',
        `/api/teams/${second.team.id}/skills/persist-src/refresh`,
        {},
      );
      expect(res.status).toBe(200);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({ description: 'v2' });
    } finally {
      second.dispose();
    }
  });

  test('R9: a source record without a team tag answers the same 404 as a missing skill — the record is not claimed and the copy is untouched', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    mkdirSync(join(skillsDir, 'leg-skill'));
    writeFileSync(join(skillsDir, 'leg-skill', 'SKILL.md'), skillMd('leg-skill', '旧'));
    const source = makeSourceDir({ 'SKILL.md': skillMd('leg-skill', '新') });
    await writeSkillSource(skillSourcesPath, {
      skillId: 'leg-skill',
      kind: 'localPath',
      ref: source,
      importedAt: 1,
      refreshedAt: null,
    });
    const s = bootServer({ skillsDir, skillSourcesPath });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/leg-skill/refresh`, {});
      expect(res.status).toBe(404);
      expect(await errorText(res)).toBe('skill leg-skill not found');
      expect(readFileSync(join(skillsDir, 'leg-skill', 'SKILL.md'), 'utf8')).toContain('旧');
      expect(readSkillSource(skillSourcesPath, 'leg-skill')?.teamId).toBeUndefined();
    } finally {
      s.dispose();
    }
  });

  test('R10: a source record owned by another team answers the same 404 as an unknown skill', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    mkdirSync(join(skillsDir, 'foreign-skill'));
    writeFileSync(join(skillsDir, 'foreign-skill', 'SKILL.md'), skillMd('foreign-skill', 'd'));
    const source = makeSourceDir({ 'SKILL.md': skillMd('foreign-skill', 'd') });
    await writeSkillSource(skillSourcesPath, {
      skillId: 'foreign-skill',
      kind: 'localPath',
      ref: source,
      importedAt: 1,
      refreshedAt: null,
      teamId: 'team-elsewhere',
    });
    const s = bootServer({ skillsDir, skillSourcesPath });
    try {
      const foreign = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/foreign-skill/refresh`,
        {},
      );
      const missing = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/never-seen/refresh`,
        {},
      );
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      const foreignBody = (await foreign.json()) as { error?: string };
      const missingBody = (await missing.json()) as { error?: string };
      expect(foreignBody.error).toBe('skill foreign-skill not found');
      expect(missingBody.error).toBe('skill never-seen not found');
    } finally {
      s.dispose();
    }
  });

  test("R11: a skill whose directory resolves outside this team's skills root answers the same 404 even when the source record matches the caller", async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const outside = makeSourceDir({ 'SKILL.md': skillMd('linked-away', 'v1') });
    symlinkSync(outside, join(skillsDir, 'linked-away'));
    const source = makeSourceDir({ 'SKILL.md': skillMd('linked-away', 'v2') });
    const s = bootServer({ skillsDir, skillSourcesPath });
    await writeSkillSource(skillSourcesPath, {
      skillId: 'linked-away',
      kind: 'localPath',
      ref: source,
      importedAt: 1,
      refreshedAt: null,
      teamId: s.team.id,
    });
    try {
      const res = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/linked-away/refresh`,
        {},
      );
      expect(res.status).toBe(404);
      expect(await errorText(res)).toBe('skill linked-away not found');
      expect(readFileSync(join(outside, 'SKILL.md'), 'utf8')).toContain('v1');
    } finally {
      s.dispose();
    }
  });

  test('R8: a URL-source refresh refetches (the mock serves different content the second time)', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    let contentVersion = 1;
    const fetch = githubMock({
      tree: () => ({
        status: 200,
        body: { truncated: false, tree: [{ path: 'SKILL.md', type: 'blob', size: 40 }] },
      }),
      raw: () => ({ status: 200, body: skillMd('url-refresh', `第 ${contentVersion} 版`) }),
    });
    const s = bootServer({ skillsDir, skillSourcesPath, skillImportFetch: fetch });
    try {
      const imported = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/acme/live-repo',
      });
      expect(imported.status).toBe(201);
      contentVersion = 2;
      const res = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/url-refresh/refresh`,
        {},
      );
      expect(res.status).toBe(200);
      expect(skillRecordSchema.parse(await res.json())).toMatchObject({ description: '第 2 版' });
      expect(readFileSync(join(skillsDir, 'url-refresh', 'SKILL.md'), 'utf8')).toContain('第 2 版');
    } finally {
      s.dispose();
    }
  });
});

describe('wire: the import/refresh endpoints are registered', () => {
  test('W1: the POST /api/teams/{id}/skills/import and refresh routes are registered', () => {
    const { app } = bootServer();
    const routes = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    expect(routes.has('POST /api/teams/:id/skills/import')).toBe(true);
    expect(routes.has('POST /api/teams/:id/skills/:sid/refresh')).toBe(true);
  });

  test('W2: the server-host import picker route no longer exists', () => {
    const { app } = bootServer();
    const routes = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    expect(routes.has('GET /api/teams/:id/skills/import-candidates')).toBe(false);
  });
});

describe('source registration failure (#1185)', () => {
  test('LP11: registration fails -> 500, the directory and the create audit row rolled back, a hand-created same-named skill still 404 on refresh', async () => {
    const skillsDir = makeRoot();
    const blocker = join(makeRoot(), 'not-a-directory');
    writeFileSync(blocker, 'x');
    const skillSourcesPath = join(blocker, 'skill-sources.json');
    const source = makeSourceDir({ 'SKILL.md': skillMd('orphan-skill', '导入正文') });
    const s = bootServer({ skillsDir, skillSourcesPath });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: source,
      });
      expect(res.status).toBe(500);
      expect(existsSync(join(skillsDir, 'orphan-skill'))).toBe(false);
      expect(
        s.db
          .select()
          .from(skillAudit)
          .all()
          .filter((row) => row.skillId === 'orphan-skill'),
      ).toEqual([]);
      const created = await req(s.app, 'POST', '/api/skills', {
        name: 'orphan-skill',
        description: '手建',
        files: [{ path: 'SKILL.md', content: skillMd('orphan-skill', '手建') }],
      });
      expect(created.status).toBe(201);
      const refresh = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/orphan-skill/refresh`,
        {},
      );
      expect(refresh.status).toBe(404);
      expect(await errorText(refresh)).toBe('skill orphan-skill not found');
    } finally {
      s.dispose();
    }
  });

  test('an empty registration is a new object: a failed write never lets the next read see that source', async () => {
    const blocker = join(makeRoot(), 'not-a-directory');
    writeFileSync(blocker, 'x');
    const path = join(blocker, 'skill-sources.json');
    await expect(
      writeSkillSource(path, {
        skillId: 'phantom-skill',
        kind: 'localPath',
        ref: '/tmp/phantom-src',
        importedAt: 1,
        refreshedAt: null,
      }),
    ).rejects.toThrow();
    expect(readSkillSource(path, 'phantom-skill')).toBeNull();
  });
});

describe('local-directory import authorization (the source is owner data)', () => {
  const OWNER = 'skill-import-owner-token-0123456789abcdef';

  async function pairDevice(s: TestServer): Promise<{ token: string; cookie: string | null }> {
    const issued = await call(s.app, 'POST', '/api/remote/pairing', { cred: OWNER });
    expect(issued.status).toBe(201);
    const { code } = (await issued.json()) as { code: string };
    const paired = await redeemTestPairing(s.app, code, 'phone');
    expect(paired.status).toBe(201);
    const { token } = (await paired.json()) as { token: string };
    return { token, cookie: paired.headers.get('set-cookie') };
  }

  test('SEC1: a paired device credential can import and refresh skills like the owner session', async () => {
    const s = bootServer({
      authToken: OWNER,
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
    });
    try {
      const { token: deviceToken, cookie } = await pairDevice(s);
      const source = makeSourceDir({ 'SKILL.md': skillMd('device-import', 'd') });
      const deviceImport = await call(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        cred: deviceToken,
        body: { localPath: source },
      });
      expect(deviceImport.status).toBe(201);

      const deviceRefresh = await call(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/skills/device-import/refresh`,
        { cred: deviceToken, body: {} },
      );
      expect(deviceRefresh.status).toBe(200);

      if (cookie !== null) {
        const source2 = makeSourceDir({ 'SKILL.md': skillMd('device-import-cookie', 'd') });
        const sessionImport = await call(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
          body: { localPath: source2 },
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
        });
        expect(sessionImport.status).toBe(201);
      }
    } finally {
      s.dispose();
    }
  });

  test('SEC2: a localPath resolving inside the Cairn home directory — directly or through a symlink — gets 400 and nothing is written', async () => {
    const home = makeRoot();
    const skillsDir = join(home, 'skills');
    const inside = join(home, 'homes', 'claude', 'skills', 'home-skill');
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(inside, 'SKILL.md'), skillMd('home-skill', 'd'));
    const linkParent = makeRoot();
    symlinkSync(inside, join(linkParent, 'alias'));
    const s = bootServer({
      skillsDir,
      skillSourcesPath: join(home, 'server', 'skill-sources.json'),
      homeDir: home,
    });
    try {
      for (const localPath of [inside, join(linkParent, 'alias')]) {
        const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
          localPath,
        });
        expect(res.status, localPath).toBe(400);
      }
      expect(existsSync(join(skillsDir, 'home-skill'))).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('SEC3: refresh of a skill imported under another team gets 404 — the source record is bound to its team', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const source = makeSourceDir({ 'SKILL.md': skillMd('foreign-skill', 'v1') });
    const a = bootServer({ skillsDir, skillSourcesPath });
    const b = bootServer({ skillsDir, skillSourcesPath });
    try {
      expect(a.team.id).not.toBe(b.team.id);
      const imported = await req(a.app, 'POST', `/api/teams/${a.team.id}/skills/import`, {
        localPath: source,
      });
      expect(imported.status).toBe(201);
      writeFileSync(join(source, 'SKILL.md'), skillMd('foreign-skill', 'v2'));
      const foreign = await req(
        b.app,
        'POST',
        `/api/teams/${b.team.id}/skills/foreign-skill/refresh`,
        {},
      );
      expect(foreign.status).toBe(404);
      const own = await req(
        a.app,
        'POST',
        `/api/teams/${a.team.id}/skills/foreign-skill/refresh`,
        {},
      );
      expect(own.status).toBe(200);
      expect(readFileSync(join(skillsDir, 'foreign-skill', 'SKILL.md'), 'utf8')).toContain('v2');
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  test('SEC5: an untagged source record answers 404 to every team — no team can claim it; the owning team re-imports instead', async () => {
    const skillsDir = makeRoot();
    const skillSourcesPath = join(makeRoot(), 'skill-sources.json');
    const source = makeSourceDir({ 'SKILL.md': skillMd('legacy-skill', 'v1') });
    const a = bootServer({ skillsDir, skillSourcesPath });
    const b = bootServer({ skillsDir, skillSourcesPath });
    try {
      const created = await req(b.app, 'POST', '/api/skills', {
        name: 'legacy-skill',
        description: 'v1',
        files: [{ path: 'SKILL.md', content: skillMd('legacy-skill', 'v1') }],
      });
      expect(created.status).toBe(201);
      await writeSkillSource(skillSourcesPath, {
        skillId: 'legacy-skill',
        kind: 'localPath',
        ref: source,
        importedAt: 1,
        refreshedAt: null,
      });
      writeFileSync(join(source, 'SKILL.md'), skillMd('legacy-skill', 'v2'));
      for (const s of [a, b]) {
        const res = await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/skills/legacy-skill/refresh`,
          {},
        );
        expect(res.status).toBe(404);
        expect(await errorText(res)).toBe('skill legacy-skill not found');
      }
      expect(readFileSync(join(skillsDir, 'legacy-skill', 'SKILL.md'), 'utf8')).toContain('v1');
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  test('SEC6: a source inside the repository or attachments directory is refused like the other cairn storage — directly or through a symlink', async () => {
    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 's.json'),
    });
    try {
      const inside = join(s.reposDir, 'src-skill');
      mkdirSync(inside, { recursive: true });
      writeFileSync(join(inside, 'SKILL.md'), skillMd('src-skill', 'd'));
      const insideAtt = join(s.attachmentsDir, 'att-skill');
      mkdirSync(insideAtt, { recursive: true });
      writeFileSync(join(insideAtt, 'SKILL.md'), skillMd('att-skill', 'd'));
      const linkParent = makeRoot();
      symlinkSync(insideAtt, join(linkParent, 'att-alias'));
      for (const localPath of [inside, insideAtt, join(linkParent, 'att-alias')]) {
        const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
          localPath,
        });
        expect(res.status, localPath).toBe(400);
      }
    } finally {
      s.dispose();
    }
  });

  test('SEC7: a dangling symlink inside the source path fails closed — nothing is written and no reconstructed path is trusted', async () => {
    const skillsDir = makeRoot();
    const parent = makeRoot();
    symlinkSync(join(parent, 'gone', 'target'), join(parent, 'link'));
    const s = bootServer({ skillsDir, skillSourcesPath: join(makeRoot(), 's.json') });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: join(parent, 'link', 'sub'),
      });
      expect(res.status).toBe(400);
      expect(readdirSync(skillsDir)).toEqual([]);
    } finally {
      s.dispose();
    }
  });

  test('SEC4: refresh re-checks the recorded source — a stored localPath inside the Cairn home gets 400 and the copy is untouched', async () => {
    const home = makeRoot();
    const skillsDir = join(home, 'skills');
    const skillSourcesPath = join(home, 'server', 'skill-sources.json');
    mkdirSync(join(skillsDir, 'inside-src'), { recursive: true });
    writeFileSync(join(skillsDir, 'inside-src', 'SKILL.md'), skillMd('inside-src', 'v1'));
    const inside = join(home, 'workspaces', 'inside-src');
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(inside, 'SKILL.md'), skillMd('inside-src', 'v2'));
    const s = bootServer({ skillsDir, skillSourcesPath, homeDir: home });
    await writeSkillSource(skillSourcesPath, {
      skillId: 'inside-src',
      kind: 'localPath',
      ref: inside,
      importedAt: 1,
      refreshedAt: null,
      teamId: s.team.id,
    });
    try {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/inside-src/refresh`, {
        replaceModified: true,
      });
      expect(res.status).toBe(400);
      expect(await errorText(res)).toContain('cannot refresh');
      expect(readFileSync(join(skillsDir, 'inside-src', 'SKILL.md'), 'utf8')).toContain('v1');
    } finally {
      s.dispose();
    }
  });

  test('github-candidates discovers repo SKILL.md files with connected token and rejects bad repo params', async () => {
    const skillsDir = makeRoot();
    mkdirSync(join(skillsDir, 'root-skill'));
    writeFileSync(join(skillsDir, 'root-skill', 'SKILL.md'), skillMd('root-skill', '已安装'));
    const seenHeaders: { url: string; auth: string | null }[] = [];
    const s = bootServer({
      skillsDir,
      skillImportFetch: async (url, init) => {
        seenHeaders.push({
          url: String(url),
          auth: new Headers(init?.headers).get('authorization'),
        });
        if (String(url) === 'https://api.github.com/repos/octo/private-skills') {
          return new Response(JSON.stringify({ default_branch: 'main' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          String(url) ===
          'https://api.github.com/repos/octo/private-skills/git/trees/main?recursive=1'
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: 'SKILL.md', type: 'blob', size: 80 },
                { path: 'nested/beta/SKILL.md', type: 'blob', size: 90 },
                { path: 'README.md', type: 'blob', size: 20 },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (
          String(url) ===
          'https://api.github.com/repos/octo/private-skills/contents/SKILL.md?ref=main'
        ) {
          return new Response(skillMd('root-skill', '根技能'), { status: 200 });
        }
        if (
          String(url) ===
          'https://api.github.com/repos/octo/private-skills/contents/nested/beta/SKILL.md?ref=main'
        ) {
          return new Response(skillMd('beta-skill', '子目录技能'), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        login: 'octo-user',
        accessToken: 'gho_private_skills_test_token',
        scope: 'repo',
      },
    );
    try {
      for (const badRef of ['not-a-repo', '../user', './repo', 'octo/..']) {
        const bad = await req(
          s.app,
          'GET',
          `/api/teams/${s.team.id}/skills/github-candidates?repo=${encodeURIComponent(badRef)}`,
        );
        expect(bad.status).toBe(400);
      }
      const badEncodedUrl = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/..%2Fuser/repos',
      });
      expect(badEncodedUrl.status).toBe(400);
      expect(seenHeaders).toHaveLength(0);

      const res = await req(
        s.app,
        'GET',
        `/api/teams/${s.team.id}/skills/github-candidates?repo=octo/private-skills`,
      );
      expect(res.status).toBe(200);
      const body = skillGithubCandidatesResponseSchema.parse(await res.json());
      expect(body.repo).toBe('octo/private-skills');
      expect(body.defaultBranch).toBe('main');
      expect(body.truncated).toBe(false);
      expect(body.candidates).toEqual([
        {
          id: 'beta-skill',
          description: '子目录技能',
          path: 'nested/beta',
          url: 'https://github.com/octo/private-skills/tree/main/nested/beta',
          alreadyImported: false,
          problem: null,
        },
        {
          id: 'root-skill',
          description: '根技能',
          path: '',
          url: 'https://github.com/octo/private-skills',
          alreadyImported: true,
          problem: null,
        },
      ]);
      expect(seenHeaders.length).toBeGreaterThanOrEqual(4);
      expect(
        seenHeaders.every((entry) => entry.auth === 'Bearer gho_private_skills_test_token'),
      ).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('auto-resolves single-skill repos under .agents/skills and rejects multi-skill repo roots with candidate names', async () => {
    const repoRoot = makeRoot();
    mkdirSync(join(repoRoot, '.agents', 'skills', 'deslopify'), { recursive: true });
    mkdirSync(join(repoRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(repoRoot, '.agents', 'skills', 'deslopify', 'SKILL.md'),
      skillMd('deslopify', 'Simplify codebase'),
    );
    symlinkSync('../.agents/skills', join(repoRoot, '.claude', 'skills'));

    const multiRepoRoot = makeRoot();
    mkdirSync(join(multiRepoRoot, '.agents', 'skills', 'alpha'), { recursive: true });
    mkdirSync(join(multiRepoRoot, '.agents', 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(multiRepoRoot, '.agents', 'skills', 'alpha', 'SKILL.md'),
      skillMd('alpha', 'A'),
    );
    writeFileSync(
      join(multiRepoRoot, '.agents', 'skills', 'beta', 'SKILL.md'),
      skillMd('beta', 'B'),
    );

    const s = bootServer({
      skillImportFetch: async (url) => {
        const u = String(url);
        if (u === 'https://api.github.com/repos/octo/single-skill-repo') {
          return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/single-skill-repo/commits/main') {
          return new Response('a'.repeat(40), { status: 200 });
        }
        if (
          u ===
          `https://api.github.com/repos/octo/single-skill-repo/git/trees/${'a'.repeat(40)}?recursive=1`
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: 'README.md', type: 'blob', size: 10 },
                { path: '.agents/skills/deslopify/SKILL.md', type: 'blob', size: 80 },
              ],
            }),
            { status: 200 },
          );
        }
        if (
          u ===
          `https://api.github.com/repos/octo/single-skill-repo/contents/.agents/skills/deslopify/SKILL.md?ref=${'a'.repeat(40)}`
        ) {
          return new Response(skillMd('deslopify-gh', 'Simplify codebase'), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/multi-skill-repo') {
          return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/multi-skill-repo/commits/main') {
          return new Response('b'.repeat(40), { status: 200 });
        }
        if (
          u ===
          `https://api.github.com/repos/octo/multi-skill-repo/git/trees/${'b'.repeat(40)}?recursive=1`
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: '.agents/skills/alpha/SKILL.md', type: 'blob', size: 40 },
                { path: '.agents/skills/beta/SKILL.md', type: 'blob', size: 40 },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const localRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: repoRoot,
      });
      expect(localRes.status).toBe(201);
      const localSkill = skillRecordSchema.parse(await localRes.json());
      expect(localSkill.id).toBe('deslopify');

      const localMulti = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        localPath: multiRepoRoot,
      });
      expect(localMulti.status).toBe(400);
      expect(String(((await localMulti.json()) as { error?: string }).error)).toContain(
        'multiple skills found',
      );

      const ghRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/single-skill-repo',
      });
      expect(ghRes.status).toBe(201);
      const ghSkill = skillRecordSchema.parse(await ghRes.json());
      expect(ghSkill.id).toBe('deslopify-gh');
      expect(readSkillSource(s.skillSourcesPath, 'deslopify-gh')?.ref).toBe(
        'https://github.com/octo/single-skill-repo/tree/main/.agents/skills/deslopify',
      );

      const ghMulti = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/multi-skill-repo',
      });
      expect(ghMulti.status).toBe(400);
      expect(String(((await ghMulti.json()) as { error?: string }).error)).toContain(
        '.agents/skills/alpha',
      );
    } finally {
      s.dispose();
    }
  });
});
