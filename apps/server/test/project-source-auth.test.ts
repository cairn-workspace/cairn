import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, parse } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { project as projectTable } from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import {
  markGithubConnectionDisconnected,
  upsertGithubConnection,
} from '../src/services/github-connection.js';
import { bootServer, insertMachine, redeemTestPairing, req, type TestServer } from './helpers.js';

const OWNER = 'project-source-owner-token-0123456789abcdef';

function makeRoot(): string {
  return makeTestTempDir('cairn-proj-src-');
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

async function pairDevice(s: TestServer): Promise<{ token: string; cookie: string | null }> {
  const issued = await call(s.app, 'POST', '/api/remote/pairing', { cred: OWNER });
  expect(issued.status).toBe(201);
  const { code } = (await issued.json()) as { code: string };
  const paired = await redeemTestPairing(s.app, code, 'phone');
  expect(paired.status).toBe(201);
  const { token } = (await paired.json()) as { token: string };
  return { token, cookie: paired.headers.get('set-cookie') };
}

interface GithubCall {
  url: string;
  authorization: string | null;
}

function githubFetchFor(reachable: string[], calls?: GithubCall[]) {
  return async (
    input: string | URL,
    init?: { headers?: Record<string, string> },
  ): Promise<Response> => {
    const url = String(input);
    if (calls !== undefined) {
      calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    }
    const hit = reachable.find((ref) => url.includes(`/repos/${ref}`));
    if (hit !== undefined) {
      return new Response(JSON.stringify({ full_name: hit }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };
}

async function fakeAppTokenSocket(): Promise<{
  socketPath: string;
  close: () => Promise<void>;
}> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        token: 'ghs_fake_app_installation',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        installationId: 7,
        appSlug: 'cairn-test-app',
      }),
    );
  });
  const socketPath = join(makeTestTempDir('cairn-app-sock-'), 'app-token.sock');
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('project repository source authorization', () => {
  test('P-SEC1: a paired device credential can bind a project to a local path like the owner token', async () => {
    const localDir = makeRoot();
    const localDir2 = makeRoot();
    const s = bootServer({ authToken: OWNER });
    try {
      const { token, cookie } = await pairDevice(s);
      const deviceCreate = await call(s.app, 'POST', '/api/projects', {
        cred: token,
        body: { name: 'device-local', kind: 'local', localPath: localDir },
      });
      expect(deviceCreate.status).toBe(201);
      if (cookie !== null) {
        const sessionCreate = await call(s.app, 'POST', '/api/projects', {
          body: { name: 'device-local-cookie', kind: 'local', localPath: localDir2 },
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
        });
        expect(sessionCreate.status).toBe(201);
      }
      const ownerCreate = await call(s.app, 'POST', '/api/projects', {
        cred: OWNER,
        body: { name: 'owner-local', kind: 'local', localPath: makeRoot() },
      });
      expect(ownerCreate.status).toBe(201);
    } finally {
      s.dispose();
    }
  });

  test('a broken workspace root does not block non-local projects or GitHub skill sources', async () => {
    const s = bootServer({
      resolveWorkspacesDir: () => {
        throw new Error('invalid workspace root');
      },
      githubFetch: githubFetchFor(['octo/demo']),
      skillImportFetch: async (input) => {
        switch (new URL(input).pathname) {
          case '/repos/octo/demo':
            return Response.json({ default_branch: 'main' });
          case '/repos/octo/demo/commits/main':
            return new Response('d'.repeat(40));
          case `/repos/octo/demo/git/trees/${'d'.repeat(40)}`:
            return Response.json({ tree: [{ path: 'SKILL.md', type: 'blob', size: 60 }] });
          case '/repos/octo/demo/contents/SKILL.md':
            return new Response('---\nname: demo\ndescription: Workspace isolation\n---\n');
          default:
            return new Response(null, { status: 404 });
        }
      },
    });
    try {
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        { teamId: s.team.id, login: 'octo', accessToken: 'test-repo-access', scope: 'repo' },
      );
      for (const body of [
        { name: 'plain' },
        { name: 'github', kind: 'github', githubRepo: 'octo/demo' },
      ]) {
        const created = await req(s.app, 'POST', '/api/projects', body);
        expect.soft(created.status, `${body.name} project`).toBe(201);
      }
      // A plain PATCH (no conversion, no local path validation) must not touch
      // the workspace root resolver at all.
      const plain = await req(s.app, 'POST', '/api/projects', { name: 'patch-me' });
      expect(plain.status).toBe(201);
      const plainId = String(((await plain.json()) as { id?: string }).id);
      const renamed = await req(s.app, 'PATCH', `/api/projects/${plainId}`, { name: 'renamed' });
      expect(renamed.status, 'plain name PATCH').toBe(200);
      expect(((await renamed.json()) as { name?: string }).name).toBe('renamed');
      const skills = `/api/teams/${s.team.id}/skills`;
      const imported = await req(s.app, 'POST', `${skills}/import`, {
        url: 'https://github.com/octo/demo',
      });
      expect.soft(imported.status, 'GitHub skill import').toBe(201);
      const refreshed = await req(s.app, 'POST', `${skills}/demo/refresh`, {});
      expect(refreshed.status, 'GitHub skill refresh').toBe(200);
    } finally {
      s.dispose();
    }
  });

  test('a broken workspace root does not block github to local conversion for a remote machine path', async () => {
    const s = bootServer({
      resolveWorkspacesDir: () => {
        throw new Error('invalid workspace root');
      },
      githubFetch: githubFetchFor(['octo/demo']),
    });
    try {
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        { teamId: s.team.id, login: 'octo', accessToken: 'test-repo-access', scope: 'repo' },
      );
      const machineId = insertMachine(s, { name: 'remote-runner' });
      const created = await req(s.app, 'POST', '/api/projects', {
        name: 'github-to-remote-local',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(created.status).toBe(201);
      const projectId = String(((await created.json()) as { id?: string }).id);
      const remotePath = join(makeRoot(), 'missing-remote-checkout');
      const converted = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
        repoKind: 'local',
        localPath: remotePath,
        localMachineId: machineId,
      });
      expect(converted.status).toBe(200);
      const body = (await converted.json()) as {
        repoKind?: string;
        localPath?: string;
        localMachineId?: string | null;
      };
      expect(body.repoKind).toBe('local');
      expect(body.localPath).toBe(remotePath);
      expect(body.localMachineId).toBe(machineId);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC2: a localPath resolving inside the cairn home directory — directly or through a symlink — gets 400', async () => {
    const home = makeRoot();
    const inside = join(home, 'server', 'repos');
    mkdirSync(inside, { recursive: true });
    const linkParent = makeRoot();
    symlinkSync(inside, join(linkParent, 'alias'));
    const s = bootServer({ homeDir: home, skillsDir: join(home, 'skills') });
    try {
      for (const localPath of [inside, join(linkParent, 'alias')]) {
        const res = await req(s.app, 'POST', '/api/projects', {
          name: 'p',
          kind: 'local',
          localPath,
        });
        expect(res.status, localPath).toBe(400);
      }
      const outside = await req(s.app, 'POST', '/api/projects', {
        name: 'p',
        kind: 'local',
        localPath: makeRoot(),
      });
      expect(outside.status).toBe(201);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC3: a github locator must be reachable through the team github connection — at create and at rebind', async () => {
    const s = bootServer({ githubFetch: githubFetchFor(['octo/demo', 'acme/ok']) });
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_source_auth', scope: 'repo' },
    );
    try {
      const denied = await req(s.app, 'POST', '/api/projects', {
        name: 'gh-missing',
        kind: 'github',
        githubRepo: 'ghost/missing',
      });
      expect(denied.status).toBe(400);
      const created = await req(s.app, 'POST', '/api/projects', {
        name: 'gh',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      const retargetBlocked = await req(s.app, 'PATCH', `/api/projects/${id}`, {
        githubRepo: 'ghost/missing',
      });
      expect(retargetBlocked.status).toBe(400);
      const retargetOk = await req(s.app, 'PATCH', `/api/projects/${id}`, {
        githubRepo: 'acme/ok',
      });
      expect(retargetOk.status).toBe(200);
    } finally {
      s.dispose();
    }
  });

  test.runIf(process.platform === 'darwin' || process.platform === 'win32')(
    'P-SEC6: a case-variant spelling of a path inside cairn dirs is refused the same (case-insensitive canonical compare)',
    async () => {
      const home = makeRoot();
      const inside = join(home, 'SubDir');
      mkdirSync(inside, { recursive: true });
      const s = bootServer({ homeDir: home });
      try {
        const res = await req(s.app, 'POST', '/api/projects', {
          name: 'p-case',
          kind: 'local',
          localPath: inside.toUpperCase(),
        });
        expect(res.status).toBe(400);
      } finally {
        s.dispose();
      }
    },
  );

  test('P-SEC7: binding the filesystem root itself is refused — the ancestor check must reach the volume root', async () => {
    const s = bootServer();
    try {
      const res = await req(s.app, 'POST', '/api/projects', {
        name: 'p-root',
        kind: 'local',
        localPath: parse(s.homeDir).root,
      });
      expect(res.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC8: configured cairn directories outside the home — a workspaces or data override — are refused as sources too', async () => {
    const workspaces = makeRoot();
    const data = makeRoot();
    const s = bootServer({
      homeDir: makeRoot(),
      workspacesDir: workspaces,
      dataDir: data,
    });
    try {
      for (const localPath of [join(workspaces, 'task-1'), join(data, 'repos')]) {
        const res = await req(s.app, 'POST', '/api/projects', {
          name: 'p-override',
          kind: 'local',
          localPath,
        });
        expect(res.status, localPath).toBe(400);
      }
    } finally {
      s.dispose();
    }
  });

  test('P-SEC9: a nonexistent tail under a symlinked parent cannot slip inside cairn dirs — and the refusal names no absolute root', async () => {
    const home = makeRoot();
    const linkParent = makeRoot();
    symlinkSync(home, join(linkParent, 'alias'));
    const s = bootServer({ homeDir: home });
    try {
      const res = await req(s.app, 'POST', '/api/projects', {
        name: 'p-sneak',
        kind: 'local',
        localPath: join(linkParent, 'alias', 'not-there-yet'),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(home);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC10: the repository and attachment roots are excluded like the other cairn storage — inside either one gets 400', async () => {
    const s = bootServer();
    try {
      for (const root of [s.reposDir, s.attachmentsDir]) {
        for (const localPath of [root, join(root, 'nested')]) {
          const res = await req(s.app, 'POST', '/api/projects', {
            name: 'p-storage',
            kind: 'local',
            localPath,
          });
          expect(res.status, localPath).toBe(400);
        }
      }
    } finally {
      s.dispose();
    }
  });

  test('P-SEC11: a dangling symlink in the middle of a localPath fails closed instead of being reconstructed', async () => {
    const parent = makeRoot();
    symlinkSync(join(parent, 'gone', 'target'), join(parent, 'link'));
    const s = bootServer({ homeDir: makeRoot() });
    try {
      const res = await req(s.app, 'POST', '/api/projects', {
        name: 'p-dangling',
        kind: 'local',
        localPath: join(parent, 'link', 'sub'),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(parent);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC12: a symlink loop fails closed instead of being accepted as a reconstructed path', async () => {
    const parent = makeRoot();
    symlinkSync(join(parent, 'loop'), join(parent, 'loop'));
    const s = bootServer({ homeDir: makeRoot() });
    try {
      const res = await req(s.app, 'POST', '/api/projects', {
        name: 'p-loop',
        kind: 'local',
        localPath: join(parent, 'loop'),
      });
      expect(res.status).toBe(400);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC13: project records include localPath for both owner and paired devices', async () => {
    const localDir = makeRoot();
    const s = bootServer({ authToken: OWNER });
    try {
      const created = await call(s.app, 'POST', '/api/projects', {
        cred: OWNER,
        body: { name: 'p-local', kind: 'local', localPath: localDir },
      });
      expect(created.status).toBe(201);
      const projectId = ((await created.json()) as { id: string }).id;
      const { token } = await pairDevice(s);

      const ownerList = await call(s.app, 'GET', '/api/projects', { cred: OWNER });
      expect(ownerList.status).toBe(200);
      const ownerRows = (await ownerList.json()) as { id: string; localPath?: string }[];
      expect(ownerRows.find((r) => r.id === projectId)?.localPath).toBe(realpathSync(localDir));

      const deviceList = await call(s.app, 'GET', '/api/projects', { cred: token });
      expect(deviceList.status).toBe(200);
      const deviceRows = (await deviceList.json()) as { id: string; localPath?: string }[];
      const deviceRow = deviceRows.find((r) => r.id === projectId);
      expect(deviceRow?.localPath).toBe(realpathSync(localDir));

      const devicePatch = await call(s.app, 'PATCH', `/api/projects/${projectId}`, {
        cred: token,
        body: { name: 'p-local-renamed' },
      });
      expect(devicePatch.status).toBe(200);
      const patched = (await devicePatch.json()) as { localPath?: string };
      expect(patched.localPath).toBe(realpathSync(localDir));
    } finally {
      s.dispose();
    }
  });

  test('P-SEC4: without a team github connection every binding path is refused — create, retarget and conversion issue no lookup', async () => {
    const calls: GithubCall[] = [];
    const s = bootServer({ githubFetch: githubFetchFor(['octo/demo', 'acme/ok'], calls) });
    try {
      const created = await req(s.app, 'POST', '/api/projects', {
        name: 'gh-no-conn',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(created.status).toBe(409);
      expect(await created.text()).toContain('connect GitHub');
      s.db
        .insert(projectTable)
        .values({
          id: 'gh-existing',
          name: 'gh-existing',
          teamId: s.team.id,
          repoKind: 'github',
          githubRepo: 'octo/demo',
        })
        .run();
      s.db
        .insert(projectTable)
        .values({
          id: 'local-existing',
          name: 'local-existing',
          teamId: s.team.id,
          repoKind: 'local',
          localPath: makeRoot(),
        })
        .run();
      const retarget = await req(s.app, 'PATCH', '/api/projects/gh-existing', {
        githubRepo: 'acme/ok',
      });
      expect(retarget.status).toBe(409);
      expect(await retarget.text()).toContain('connect GitHub');
      const conversion = await req(s.app, 'PATCH', '/api/projects/local-existing', {
        repoKind: 'github',
        githubRepo: 'acme/ok',
      });
      expect(conversion.status).toBe(409);
      expect(calls).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC5: a live installation token is never used to admit a binding — the lookup carries only the team connection token', async () => {
    const socket = await fakeAppTokenSocket();
    const calls: GithubCall[] = [];
    const s = bootServer({
      githubAppTokenSocket: socket.socketPath,
      githubFetch: async (input, init) => {
        const url = String(input);
        calls.push({
          url,
          authorization: new Headers(
            (init as { headers?: Record<string, string> } | undefined)?.headers,
          ).get('authorization'),
        });
        if (url.includes('/installation/repositories')) {
          return new Response(
            JSON.stringify({
              total_count: 1,
              repositories: [{ full_name: 'octo/demo' }],
            }),
            { status: 200 },
          );
        }
        const hit = url.includes('/repos/octo/demo');
        return new Response(JSON.stringify({ full_name: 'octo/demo' }), {
          status: hit ? 200 : 404,
        });
      },
    });
    try {
      const refused = await req(s.app, 'POST', '/api/projects', {
        name: 'gh-app-token',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(refused.status).toBe(409);
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          login: 'octo',
          accessToken: 'ghp_team_admission',
          scope: 'repo',
        },
      );
      const created = await req(s.app, 'POST', '/api/projects', {
        name: 'gh-team-token',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(created.status).toBe(201);
      const probes = calls.filter((c) => c.url.includes('/repos/octo/demo'));
      expect(probes).toHaveLength(1);
      expect(probes[0]?.authorization).toBe('Bearer ghp_team_admission');
    } finally {
      s.dispose();
      await socket.close();
    }
  });

  test('P-SEC9: a github bind is refused when the probed connection is disconnected or replaced in flight', async () => {
    let probeHook: () => void = () => undefined;
    const probeFetch: FetchLike = (input, init) => {
      probeHook();
      return githubFetchFor(['octo/demo'])(input, init);
    };
    const s = bootServer({ githubFetch: probeFetch });
    const deps = { db: s.db, box: s.secretBox };
    const connect = () =>
      upsertGithubConnection(deps, {
        teamId: s.team.id,
        login: 'octo',
        accessToken: 'ghp_pin_race',
        scope: 'repo',
      });
    const createGh = () =>
      req(s.app, 'POST', '/api/projects', {
        name: 'gh',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
    const projectCount = () => s.db.select().from(projectTable).all().length;
    try {
      connect();
      probeHook = () => markGithubConnectionDisconnected(deps, s.team.id, 'revoked during bind');
      expect((await createGh()).status).toBe(409);
      expect(projectCount()).toBe(0);

      connect();
      probeHook = () => connect();
      expect((await createGh()).status).toBe(409);
      expect(projectCount()).toBe(0);

      probeHook = () => undefined;
      expect((await createGh()).status).toBe(201);
      expect(projectCount()).toBe(1);
    } finally {
      s.dispose();
    }
  });

  test('P-SEC10: a github retarget is refused when the connection is disconnected in flight', async () => {
    let probeHook: () => void = () => undefined;
    const probeFetch: FetchLike = (input, init) => {
      probeHook();
      return githubFetchFor(['octo/demo', 'acme/ok'])(input, init);
    };
    const s = bootServer({ githubFetch: probeFetch });
    const deps = { db: s.db, box: s.secretBox };
    upsertGithubConnection(deps, {
      teamId: s.team.id,
      login: 'octo',
      accessToken: 'ghp_pin_race',
      scope: 'repo',
    });
    try {
      const created = await req(s.app, 'POST', '/api/projects', {
        name: 'gh',
        kind: 'github',
        githubRepo: 'octo/demo',
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      probeHook = () => markGithubConnectionDisconnected(deps, s.team.id, 'revoked during bind');
      const retarget = await req(s.app, 'PATCH', `/api/projects/${id}`, {
        githubRepo: 'acme/ok',
      });
      expect(retarget.status).toBe(409);
      expect(
        s.db.select().from(projectTable).where(eq(projectTable.id, id)).get()?.githubRepo,
      ).toBe('octo/demo');
    } finally {
      s.dispose();
    }
  });

  test('P-SEC11: repository read errors disclose the localPath to both paired devices and owner', async () => {
    const s = bootServer({ authToken: OWNER });
    const missing = join(makeRoot(), 'gone');
    const notDir = join(makeRoot(), 'not-a-dir');
    writeFileSync(notDir, 'file');
    s.db
      .insert(projectTable)
      .values([
        { id: 'proj-missing', name: 'm', teamId: s.team.id, repoKind: 'local', localPath: missing },
        { id: 'proj-notdir', name: 'n', teamId: s.team.id, repoKind: 'local', localPath: notDir },
      ])
      .run();
    const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error ?? '';
    try {
      const { token } = await pairDevice(s);
      const deviceMissing = await call(s.app, 'GET', '/api/projects/proj-missing/files', {
        cred: token,
      });
      expect(deviceMissing.status).toBe(404);
      expect(await errorOf(deviceMissing)).toContain(missing);
      const deviceNotDir = await call(s.app, 'GET', '/api/projects/proj-notdir/files', {
        cred: token,
      });
      expect(deviceNotDir.status).toBe(404);
      expect(await errorOf(deviceNotDir)).toContain(notDir);
      const deviceBranches = await call(s.app, 'GET', '/api/projects/proj-missing/branches', {
        cred: token,
      });
      expect(await errorOf(deviceBranches)).toContain(missing);
      const deviceImport = await call(s.app, 'POST', `/api/teams/${s.team.id}/memory-imports`, {
        cred: token,
        body: { projectId: 'proj-missing', file: 'CLAUDE.md' },
      });
      expect(deviceImport.status).toBe(404);
      expect(await errorOf(deviceImport)).toContain(missing);

      const ownerMissing = await call(s.app, 'GET', '/api/projects/proj-missing/files', {
        cred: OWNER,
      });
      expect(await errorOf(ownerMissing)).toContain(missing);
      const ownerNotDir = await call(s.app, 'GET', '/api/projects/proj-notdir/files', {
        cred: OWNER,
      });
      expect(await errorOf(ownerNotDir)).toContain(notDir);
      const ownerImport = await call(s.app, 'POST', `/api/teams/${s.team.id}/memory-imports`, {
        cred: OWNER,
        body: { projectId: 'proj-missing', file: 'CLAUDE.md' },
      });
      expect(await errorOf(ownerImport)).toContain(missing);
    } finally {
      s.dispose();
    }
  });
});
