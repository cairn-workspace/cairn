import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineEnrollResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { openMemoryDb } from '../src/db/client.js';
import { mcpConnector, skillState, team } from '../src/db/schema.js';
import { buildLazySkillsIndexBlock } from '../src/services/oar-worker-dispatch.js';
import {
  buildMachineSyncBundle,
  computeSyncRevision,
  ingestMachineSyncReport,
  type SecretBox,
} from '../src/services/skills-sync.js';
import { bootServer, issueApiKey } from './helpers.js';

const testBox: SecretBox = {
  seal: (plaintext) => `sealed:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
  open: (ciphertext) => Buffer.from(ciphertext.replace(/^sealed:/, ''), 'base64').toString('utf8'),
};

describe('s290 server bidirectional skills/mcp sync, secrets, and lazy skill:// dispatch', () => {
  it('ingests local skill + stdio MCP from machine A, encrypts secrets, tracks availability, and syncs to machine B', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(team).values({ id: 'team-s290', name: 'S290 Team', createdAt: now }).run();
    const skillsDir = mkdtempSync(join(tmpdir(), 'cairn-s290-skills-'));
    const deps = { db, box: testBox, skillsDir };

    const bundleA = ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId: 'team-s290' },
      {
        discoveredSkills: [
          {
            slug: 'local-deploy',
            name: 'Local Deploy',
            description: 'Local deploy checklist',
            content:
              '---\nname: Local Deploy\ndescription: Local deploy checklist\n---\nRun checks.\n',
            harness: 'claude',
            path: '/home/user/.claude/skills/local-deploy/SKILL.md',
          },
        ],
        discoveredMcpServers: [
          {
            name: 'local-github',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_secret_value_290' },
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
        ],
      },
    );

    expect(bundleA.skills.some((s) => s.slug === 'local-deploy')).toBe(true);
    const mcpA = bundleA.mcpServers.find((m) => m.slug === 'local-github');
    expect(mcpA).toBeDefined();
    expect(mcpA?.env).toEqual({ GITHUB_TOKEN: 'ghp_secret_value_290' });

    const storedRow = db.select().from(mcpConnector).where(eq(mcpConnector.id, mcpA!.id)).get();
    expect(storedRow?.valuesCipher).toMatch(/^sealed:/);
    expect(storedRow?.valuesCipher).not.toContain('ghp_secret_value_290');
    expect(storedRow?.origin).toBe('local');
    expect(storedRow?.sourceHarness).toBe('claude');

    const bundleB = ingestMachineSyncReport(
      deps,
      { id: 'm-b', teamId: 'team-s290' },
      {
        availability: [{ connectorId: mcpA!.id, available: false, reason: 'command_not_found' }],
      },
    );
    expect(bundleB.skills.some((s) => s.slug === 'local-deploy')).toBe(true);
    expect(bundleB.mcpServers.some((m) => m.slug === 'local-github')).toBe(true);

    const updatedRow = db.select().from(mcpConnector).where(eq(mcpConnector.id, mcpA!.id)).get();
    expect(updatedRow?.machineAvailability?.['m-b']?.available).toBe(false);
    expect(updatedRow?.machineAvailability?.['m-b']?.reason).toBe('command_not_found');

    const freshBundle = buildMachineSyncBundle(deps, { id: 'm-b', teamId: 'team-s290' });
    expect(freshBundle.syncRevision).toBeTruthy();
  });

  it('injects Amp-style lazy skill:// index into OAR worker dispatch prompt', () => {
    const block = buildLazySkillsIndexBlock([
      {
        id: 'sk-123',
        name: 'deploy-check',
        description: 'Verify deployment health',
      },
    ]);
    expect(block).toContain('skill://sk-123/SKILL.md');
    expect(block).toContain('deploy-check');
  });

  it('bundles multi-file skills (excluding .git, >256KB, NUL binary) and bumps syncRevision when ancillary script changes', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(team).values({ id: 'team-multi', name: 'Multi Team', createdAt: now }).run();
    const skillsDir = mkdtempSync(join(tmpdir(), 'cairn-multi-skills-'));
    const skillDir = join(skillsDir, 'ops-tool');
    mkdirSync(join(skillDir, 'scripts'), { recursive: true });
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    mkdirSync(join(skillDir, 'agents'), { recursive: true });
    mkdirSync(join(skillDir, '.git'), { recursive: true });

    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: ops-tool\ndescription: Ops tool\n---\nInstructions\n',
      'utf8',
    );
    writeFileSync(join(skillDir, 'scripts', 'ping.sh'), '#!/bin/sh\necho v1\n', 'utf8');
    writeFileSync(join(skillDir, 'references', 'a.md'), '# Ref A\n', 'utf8');
    writeFileSync(join(skillDir, 'agents', 'foo.md'), '# Foo Agent\n', 'utf8');
    writeFileSync(join(skillDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(skillDir, 'references', 'huge.txt'), 'a'.repeat(262_145), 'utf8');
    writeFileSync(join(skillDir, 'scripts', 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));

    const deps = { db, box: testBox, skillsDir };
    const rev1 = computeSyncRevision(deps, 'team-multi');
    const bundle1 = buildMachineSyncBundle(deps, { id: 'm-1', teamId: 'team-multi' });
    const sk = bundle1.skills.find((s) => s.slug === 'ops-tool');
    expect(sk).toBeDefined();
    expect(sk?.updatedAt).toBeTypeOf('number');
    expect(sk?.files?.map((f) => f.path).sort()).toEqual([
      'SKILL.md',
      'agents/foo.md',
      'references/a.md',
      'scripts/ping.sh',
    ]);

    writeFileSync(join(skillDir, 'scripts', 'ping.sh'), '#!/bin/sh\necho v2\n', 'utf8');
    const rev2 = computeSyncRevision(deps, 'team-multi');
    expect(rev2).not.toBe(rev1);
  });

  it('ingests multi-file skills with traversal protection and updates existing slug by updatedAt or missing ancillary files', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(team).values({ id: 'team-ingest', name: 'Ingest Team', createdAt: now }).run();
    const rootTmp = mkdtempSync(join(tmpdir(), 'cairn-ingest-root-'));
    const skillsDir = join(rootTmp, 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const deps = { db, box: testBox, skillsDir };

    const t1 = now - 60_000;
    ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId: 'team-ingest' },
      {
        discoveredSkills: [
          {
            slug: 'deploy-helper',
            name: 'deploy-helper',
            harness: 'claude',
            path: '~/.claude/skills/deploy-helper/SKILL.md',
            content: '---\nname: deploy-helper\ndescription: v1\n---\nBody v1\n',
            files: [
              {
                path: 'SKILL.md',
                content: '---\nname: deploy-helper\ndescription: v1\n---\nBody v1\n',
              },
              { path: '../escaped.txt', content: 'should-not-write' },
              { path: '/abs-escaped.txt', content: 'should-not-write' },
            ] as unknown as Array<{ path: string; content: string }>,
            updatedAt: t1,
          },
        ],
      },
    );

    expect(existsSync(join(rootTmp, 'escaped.txt'))).toBe(false);
    expect(existsSync(join(skillsDir, 'abs-escaped.txt'))).toBe(false);
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'SKILL.md'), 'utf8')).toContain('Body v1');

    const t0 = now - 120_000;
    ingestMachineSyncReport(
      deps,
      { id: 'm-stale', teamId: 'team-ingest' },
      {
        discoveredSkills: [
          {
            slug: 'deploy-helper',
            name: 'deploy-helper',
            harness: 'codex',
            path: '~/.codex/skills/deploy-helper/SKILL.md',
            content: '---\nname: deploy-helper\ndescription: stale\n---\nBody stale\n',
            files: [
              {
                path: 'SKILL.md',
                content: '---\nname: deploy-helper\ndescription: stale\n---\nBody stale\n',
              },
              { path: 'scripts/run.sh', content: 'echo backfill\n' },
            ],
            updatedAt: t0,
          },
        ],
      },
    );
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'SKILL.md'), 'utf8')).toContain('Body v1');
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'scripts', 'run.sh'), 'utf8')).toBe(
      'echo backfill\n',
    );

    const t2 = now - 10_000;
    ingestMachineSyncReport(
      deps,
      { id: 'm-newer', teamId: 'team-ingest' },
      {
        discoveredSkills: [
          {
            slug: 'deploy-helper',
            name: 'deploy-helper',
            harness: 'cursor',
            path: '~/.cursor/skills/deploy-helper/SKILL.md',
            content: '---\nname: deploy-helper\ndescription: v2\n---\nBody v2\n',
            files: [
              {
                path: 'SKILL.md',
                content: '---\nname: deploy-helper\ndescription: v2\n---\nBody v2\n',
              },
              { path: 'scripts/run.sh', content: 'echo v2\n' },
            ],
            updatedAt: t2,
          },
        ],
      },
    );
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'SKILL.md'), 'utf8')).toContain('Body v2');
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'scripts', 'run.sh'), 'utf8')).toBe(
      'echo v2\n',
    );
    const stRow = deps.db
      .select()
      .from(skillState)
      .where(eq(skillState.skillId, 'deploy-helper'))
      .get();
    expect(stRow?.sourceHarness).toBe('cursor');
    expect(stRow?.sourceMachineId).toBe('m-newer');

    const tOld = now - 90_000;
    ingestMachineSyncReport(
      deps,
      { id: 'm-older', teamId: 'team-ingest' },
      {
        discoveredSkills: [
          {
            slug: 'deploy-helper',
            name: 'deploy-helper',
            harness: 'claude',
            path: '~/.claude/skills/deploy-helper/SKILL.md',
            content: '---\nname: deploy-helper\ndescription: older\n---\nBody older\n',
            files: [
              {
                path: 'SKILL.md',
                content: '---\nname: deploy-helper\ndescription: older\n---\nBody older\n',
              },
              { path: 'scripts/run.sh', content: 'echo older\n' },
            ],
            updatedAt: tOld,
          },
        ],
      },
    );
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'SKILL.md'), 'utf8')).toContain('Body v2');
    expect(readFileSync(join(skillsDir, 'deploy-helper', 'scripts', 'run.sh'), 'utf8')).toBe(
      'echo v2\n',
    );
    const stRowAfter = deps.db
      .select()
      .from(skillState)
      .where(eq(skillState.skillId, 'deploy-helper'))
      .get();
    expect(stRowAfter?.sourceHarness).toBe('cursor');
  });

  it('preserves original MCP label (e.g. iphone_use), marks oauthProxied, and withholds OAuth headers from sync bundle', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(team).values({ id: 'team-mcp-meta', name: 'MCP Meta Team', createdAt: now }).run();
    const skillsDir = mkdtempSync(join(tmpdir(), 'cairn-mcp-meta-skills-'));
    const deps = { db, box: testBox, skillsDir };

    db.insert(mcpConnector)
      .values({
        id: 'conn-oauth-1',
        teamId: 'team-mcp-meta',
        slug: 'linear',
        label: 'Linear',
        catalogId: 'linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        command: null,
        args: null,
        scope: 'global',
        projectId: null,
        enabled: true,
        machineIds: null,
        origin: 'cairn',
        sourceHarness: null,
        sourceMachineId: null,
        machineAvailability: null,
        headerNames: ['X-Custom-Header'],
        valuesCipher: testBox.seal(JSON.stringify({ 'X-Custom-Header': 'secret-header-value' })),
        authKind: 'oauth',
        oauthMeta: null,
        oauthCipher: testBox.seal(JSON.stringify({ accessToken: 'oauth_tok_secret' })),
        authRevision: 1,
        tokenGeneration: 1,
        status: 'connected',
        statusReason: null,
        toolCount: 1,
        toolsJson: null,
        composioSession: null,
        composioAccount: null,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const bundle = ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId: 'team-mcp-meta' },
      {
        discoveredMcpServers: [
          {
            name: 'iphone_use',
            transport: 'stdio',
            command: 'npx',
            args: ['iphone-use-mcp'],
            scope: 'global',
            harness: 'codex',
            configPath: '~/.codex/config.toml',
          },
          {
            name: 'simple',
            transport: 'stdio',
            command: 'npx',
            args: ['simple-mcp'],
            scope: 'global',
            harness: 'codex',
            configPath: '~/.codex/config.toml',
          },
        ],
      },
    );

    const iphoneMcp = bundle.mcpServers.find((m) => m.slug === 'iphone-use');
    expect(iphoneMcp?.label).toBe('iphone_use');
    expect(iphoneMcp?.originalName).toBe('iphone_use');
    expect(iphoneMcp?.oauthProxied).toBe(false);

    const simpleMcp = bundle.mcpServers.find((m) => m.slug === 'simple');
    expect(simpleMcp?.originalName).toBeNull();
    expect(simpleMcp?.oauthProxied).toBe(false);

    const linearMcp = bundle.mcpServers.find((m) => m.slug === 'linear');
    expect(linearMcp?.oauthProxied).toBe(true);
    expect(linearMcp?.originalName).toBe('Linear');
    expect(linearMcp?.headers).toBeUndefined();
  });

  it('proxies HTTP MCP JSON-RPC via POST /api/machine/mcp-proxy/:slug, enforces machineIds, refreshes OAuth on 401, and streams SSE', async () => {
    let upstreamAccessToken = 'tok_expired';
    let upstreamCalls = 0;
    const seenHeaders: Array<Record<string, string>> = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.origin === 'https://auth.example.com' && url.pathname === '/token') {
        upstreamAccessToken = 'tok_refreshed';
        return new Response(
          JSON.stringify({
            access_token: 'tok_refreshed',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt_next',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.origin === 'https://mcp.example.com' && url.pathname === '/mcp') {
        upstreamCalls += 1;
        seenHeaders.push({
          authorization: req.headers.get('authorization') ?? '',
          accept: req.headers.get('accept') ?? '',
          'mcp-session-id': req.headers.get('mcp-session-id') ?? '',
        });
        if (req.headers.get('authorization') !== 'Bearer tok_refreshed') {
          return new Response(JSON.stringify({ error: 'invalid_token' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        const bodyText = await req.text();
        const parsed = JSON.parse(bodyText) as { method?: string };
        if (parsed.method === 'stream/test') {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: message\ndata: {"result":"ok"}\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'mcp-session-id': 'sess-upstream-2',
            },
          });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-upstream-1',
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;

    const s = bootServer({
      mcpFetch: mockFetch,
      mcpDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const apiKeyA = await issueApiKey(s);
    const apiKeyB = await issueApiKey(s);
    const enrollResA = await s.app.request('/api/machine/enroll', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKeyA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(readyMachine({ teamId: s.team.id, name: 'machine-a' })),
    });
    const machineA = machineEnrollResponseSchema.parse(await enrollResA.json());

    const enrollResB = await s.app.request('/api/machine/enroll', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKeyB}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(readyMachine({ teamId: s.team.id, name: 'machine-b' })),
    });
    const machineB = machineEnrollResponseSchema.parse(await enrollResB.json());

    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values({
        id: 'conn-proxy-oauth',
        teamId: s.team.id,
        slug: 'linear-proxy',
        label: 'Linear Proxy',
        catalogId: null,
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        command: null,
        args: null,
        scope: 'global',
        projectId: null,
        enabled: true,
        machineIds: [machineA.machineId],
        origin: 'cairn',
        sourceHarness: null,
        sourceMachineId: null,
        machineAvailability: null,
        headerNames: [],
        valuesCipher: null,
        authKind: 'oauth',
        oauthMeta: {
          issuer: 'https://auth.example.com',
          authorizationEndpoint: 'https://auth.example.com/authorize',
          tokenEndpoint: 'https://auth.example.com/token',
          authorizationServerUrl: 'https://auth.example.com',
          resource: 'https://mcp.example.com/mcp',
          tokenAuthMethods: ['none'],
          redirectUri: 'https://cairn.local/api/oauth/callback',
          scope: null,
        },
        oauthCipher: s.secretBox.seal(
          JSON.stringify({
            client: { client_id: 'cid-1' },
            accessToken: upstreamAccessToken,
            refreshToken: 'rt_initial',
            expiresAt: now + 3_600_000,
          }),
        ),
        authRevision: 1,
        tokenGeneration: 1,
        status: 'connected',
        statusReason: null,
        toolCount: 1,
        toolsJson: null,
        composioSession: null,
        composioAccount: null,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const unauthRes = await s.app.request('/api/machine/mcp-proxy/linear-proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauthRes.status).toBe(401);

    const forbiddenRes = await s.app.request('/api/machine/mcp-proxy/linear-proxy', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(forbiddenRes.status).toBe(403);

    const proxyRes = await s.app.request('/api/machine/mcp-proxy/linear-proxy', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'client-sess-1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get('mcp-session-id')).toBe('sess-upstream-1');
    expect(proxyRes.headers.get('content-type')).toContain('application/json');
    expect(await proxyRes.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    expect(upstreamCalls).toBe(2);
    expect(seenHeaders[0]).toEqual({
      authorization: 'Bearer tok_expired',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': 'client-sess-1',
    });
    expect(seenHeaders[1]).toEqual({
      authorization: 'Bearer tok_refreshed',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': 'client-sess-1',
    });

    const sseRes = await s.app.request('/api/machine/mcp-proxy/linear-proxy', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineA.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'stream/test' }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('mcp-session-id')).toBe('sess-upstream-2');
    expect(await sseRes.text()).toContain('data: {"result":"ok"}');
  });
});
