import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  actionJournal,
  actionProposal,
  chief,
  chiefThread,
  coordinatorInput,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { answerProposal, dispatchActionWakes } from '../src/services/actions/action-proposals.js';
import * as broker from '../src/services/integrations/connector-broker.js';
import {
  assertBrokerUrlSafe,
  type ConnectorBrokerDeps,
  type ConnectorCallContext,
  connectorToolDefsForTeam,
  connectorToolDescriptorsForTeam,
  createTokenBrokerFetch,
  type DnsLookupFn,
  executeConnectorToolCall,
  OFFICIAL_SAAS_MCP_ENDPOINTS,
  sanitizeBrokerText,
} from '../src/services/integrations/connector-broker.js';
import { createBrokerFetch } from '../src/services/integrations/connector-url-safety.js';
import {
  mcpConnectorDepsOf,
  newMcpOAuthState,
  publicOAuthFetch,
} from '../src/services/integrations/mcp-servers.js';
import { fakeMcp, insertConnector } from './fake-mcp-connector.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const publicDnsLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

function world(opts: { untrustedTurn?: boolean; dnsLookupFn?: DnsLookupFn } = {}) {
  const mcp = fakeMcp();
  const s = bootServer({
    mcpFetch: mcp.fetch,
    mcpDnsLookupFn: opts.dnsLookupFn ?? publicDnsLookup,
  });
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-a',
      chiefId: 'chief-a',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'thread',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'thread-a',
      sessionOpenedAt: 1,
    })
    .run();
  const deps: ConnectorBrokerDeps = {
    db: s.db,
    mcp: {
      db: s.db,
      box: s.secretBox,
      mcpConfigPath: join(s.reposDir, 'absent-mcp.json'),
      fetch: mcp.fetch,
      oauthFetch: mcp.fetch,
      oauthState: newMcpOAuthState(),
      dnsLookupFn: opts.dnsLookupFn ?? publicDnsLookup,
    },
    reposDir: s.reposDir,
    hub: s.hub,
    convHub: s.convHub,
    user: s.user,
  };
  const ctx: ConnectorCallContext = {
    teamId: s.team.id,
    threadId: 'thread-a',
    scopeProjectId: null,
    mcpGrant: ['gmail', 'dead', 'nope'],
    ...(opts.untrustedTurn === true ? { untrustedTurn: true } : {}),
  };
  return { s, mcp, deps, ctx };
}

function journalRows(s: TestServer) {
  return s.db.select().from(actionJournal).where(eq(actionJournal.teamId, s.team.id)).all();
}

async function expectHttpError(
  call: () => Promise<string>,
  status: number,
  match: RegExp,
): Promise<void> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(status);
    expect((error as HttpError).message).toMatch(match);
    return;
  }
  throw new Error('expected an HttpError');
}

describe('connectorToolDefsForTeam', () => {
  test('emits connector_<slug>__<tool> defs for connected rows only', () => {
    const { s } = world();
    insertConnector(s);
    insertConnector(s, { slug: 'notion', status: 'needs_auth' });
    insertConnector(s, { slug: 'slack', status: 'revoked' });
    const defs = connectorToolDefsForTeam(s.db, s.team.id);
    expect(defs.map((def) => def.name)).toEqual([
      'connector_gmail__GMAIL_FETCH',
      'connector_gmail__GMAIL_SEND',
      'connector_gmail__GMAIL_DELETE',
    ]);
    expect(defs[1]?.parameters).toEqual({
      type: 'object',
      required: ['to'],
      properties: { to: { type: 'string' }, body: { type: 'string' } },
    });
    s.dispose();
  });

  test('preserves cached tools during transient error status while omitting needs_auth and revoked', () => {
    const { s } = world();
    insertConnector(s, { slug: 'github', status: 'error' });
    insertConnector(s, { slug: 'notion', status: 'needs_auth' });
    insertConnector(s, { slug: 'slack', status: 'revoked' });
    const defs = connectorToolDefsForTeam(s.db, s.team.id);
    expect(defs.map((def) => def.name)).toEqual([
      'connector_github__GMAIL_FETCH',
      'connector_github__GMAIL_SEND',
      'connector_github__GMAIL_DELETE',
    ]);
    s.dispose();
  });

  test('sanitizes third-party inputSchema into the daemon tool vocabulary', () => {
    const { s } = world();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'GMAIL_LIST',
          description: 'list mail',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['label'],
            properties: {
              label: { type: 'string', enum: ['INBOX', 'SENT'], default: 'INBOX' },
              max: { type: 'integer', minimum: 1 },
              filter: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
              cursor: { type: ['string', 'null'] },
            },
          },
        },
      ],
    });
    const defs = connectorToolDefsForTeam(s.db, s.team.id);
    expect(defs[0]?.parameters).toEqual({
      type: 'object',
      required: ['label'],
      properties: {
        label: { type: 'string' },
        max: { type: 'integer' },
        filter: { type: 'string' },
        cursor: { type: 'string' },
      },
    });
    s.dispose();
  });

  test('filters connectorToolDefsForTeam to readOnlyHint === true when readOnlyOnly is set while preserving worker descriptors', () => {
    const { s } = world();
    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'read',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'push_files',
          description: 'write',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false },
        },
        {
          name: 'merge_pr',
          description: 'write unannotated',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
    expect(
      connectorToolDefsForTeam(s.db, s.team.id, { readOnlyOnly: true }).map((d) => d.name),
    ).toEqual(['connector_github__get_issue']);
    expect(connectorToolDefsForTeam(s.db, s.team.id).map((d) => d.name)).toEqual([
      'connector_github__get_issue',
      'connector_github__push_files',
      'connector_github__merge_pr',
    ]);
    expect(connectorToolDescriptorsForTeam(s.db, s.team.id).map((d) => d.name)).toEqual([
      'connector_github__get_issue',
      'connector_github__push_files',
      'connector_github__merge_pr',
    ]);
    s.dispose();
  });
});

describe('executeConnectorToolCall validation', () => {
  test.each([
    'connector_',
    'connector_gmail',
    'connector__GMAIL_FETCH',
    'connector_gmail__',
    'gmail__GMAIL_FETCH',
  ])('rejects the garbled name %s without an upstream call or journal', async (name) => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, name, {}),
      400,
      /unknown connector tool/,
    );
    expect(mcp.calls).toHaveLength(0);
    expect(journalRows(s)).toHaveLength(0);
    s.dispose();
  });

  test('rejects an unknown slug and journals the error', async () => {
    const { s, mcp, deps, ctx } = world();
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_nope__X', {}),
      400,
      /unknown connector nope/,
    );
    expect(journalRows(s)).toMatchObject([
      { actionId: 'connector.nope.X', targetId: 'nope', kind: 'error', actor: 'coordinator' },
    ]);
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });

  test('refuses a connector outside the step grant and still executes a granted one', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    await expectHttpError(
      () =>
        executeConnectorToolCall(
          deps,
          { ...ctx, mcpGrant: ['slack'] },
          'connector_gmail__GMAIL_FETCH',
          {},
        ),
      403,
      /grant/,
    );
    await expectHttpError(
      () =>
        executeConnectorToolCall(
          deps,
          { ...ctx, mcpGrant: [] },
          'connector_gmail__GMAIL_FETCH',
          {},
        ),
      403,
      /grant/,
    );
    expect(mcp.calls).toHaveLength(0);
    const out = await executeConnectorToolCall(
      deps,
      { ...ctx, mcpGrant: ['gmail'] },
      'connector_gmail__GMAIL_FETCH',
      {},
    );
    expect(out).toContain('inbox-ok');
    s.dispose();
  });

  test('rejects a connector that is not connected', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, { status: 'needs_auth' });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {}),
      409,
      /is needs_auth/,
    );
    insertConnector(s, { slug: 'dead', status: 'revoked' });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_dead__GMAIL_FETCH', {}),
      409,
      /is revoked/,
    );
    expect(mcp.calls).toHaveLength(0);
    expect(journalRows(s).filter((row) => row.kind === 'error')).toHaveLength(2);
    s.dispose();
  });

  test('rejects a tool missing from the cached tools/list', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FAKE', {}),
      400,
      /has no tool GMAIL_FAKE/,
    );
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });

  test('rejects arguments that fail the cached input schema', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', {}),
      400,
      /missing to/,
    );
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', { to: 42 }),
      400,
      /expected string/,
    );
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', { smuggle: true }),
      400,
      /unexpected smuggle/,
    );
    expect(mcp.calls).toHaveLength(0);
    expect(journalRows(s).filter((row) => row.kind === 'error')).toHaveLength(3);
    s.dispose();
  });

  test.each(['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__'])(
    'rejects the extra key %s under additionalProperties:false instead of reading it off the prototype',
    async (extra) => {
      const { s, mcp, deps, ctx } = world();
      insertConnector(s);
      const params = JSON.parse(`{"to":"a@b.c","${extra}":{}}`) as Record<string, unknown>;
      await expectHttpError(
        () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', params),
        400,
        new RegExp(`unexpected ${extra}`),
      );
      expect(mcp.calls).toHaveLength(0);
      s.dispose();
    },
  );

  test.each(['toString', 'constructor', '__proto__'])(
    'rejects a call that never sent the required key %s instead of seeing the inherited member',
    async (required) => {
      const { s, mcp, deps, ctx } = world();
      insertConnector(s, {
        toolsJson: [
          {
            name: 'PING',
            description: 'ping',
            inputSchema: {
              type: 'object',
              required: ['to', required],
              properties: {
                to: { type: 'string' },
                [required]: { type: 'string' },
              },
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
          },
        ],
      });
      await expectHttpError(
        () => executeConnectorToolCall(deps, ctx, 'connector_gmail__PING', { to: 'a@b.c' }),
        400,
        new RegExp(`missing ${required}`),
      );
      expect(mcp.calls).toHaveLength(0);
      s.dispose();
    },
  );

  test('the extra-key check also applies inside a nested object property', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'PING',
          description: 'ping',
          inputSchema: {
            type: 'object',
            properties: {
              cfg: {
                type: 'object',
                properties: { x: { type: 'string' } },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__PING', { cfg: { toString: 1 } }),
      400,
      /unexpected toString/,
    );
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });

  test('refuses a connector whose host resolves to a private address before dispatching', async () => {
    const { s, mcp, deps, ctx } = world({
      dnsLookupFn: async () => [{ address: '10.0.0.5', family: 4 }],
    });
    insertConnector(s);
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {}),
      403,
      /private address/,
    );
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });

  test.each(['https://127.0.0.1:8443/mcp', 'https://[::1]/mcp', 'https://evil.localhost/mcp'])(
    'refuses the loopback connector url %s before dispatching',
    async (url) => {
      const { s, mcp, deps, ctx } = world();
      insertConnector(s, { url });
      await expectHttpError(
        () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {}),
        403,
        /blocked private or metadata host/,
      );
      expect(mcp.calls).toHaveLength(0);
      s.dispose();
    },
  );

  test('rejects an input schema that is not a JSON Schema object or boolean', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'GMAIL_FETCH',
          description: 'read mail',
          inputSchema: [],
        },
      ],
    });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {}),
      400,
      /schema/,
    );
    expect(mcp.calls).toHaveLength(0);
    expect(journalRows(s).filter((row) => row.kind === 'error')).toHaveLength(1);
    s.dispose();
  });

  test('turns a schema the validator cannot compile into a 400 with an error journal', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'GMAIL_FETCH',
          description: 'read mail',
          inputSchema: {
            type: 'object',
            properties: { q: { $ref: '#/$defs/missing' } },
          },
        },
      ],
    });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', { q: 42 }),
      400,
      /schema/,
    );
    expect(mcp.calls).toHaveLength(0);
    expect(journalRows(s).filter((row) => row.kind === 'error')).toHaveLength(1);
    s.dispose();
  });

  test('validates $ref/$defs input schemas instead of ignoring the reference', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'GMAIL_FETCH',
          description: 'read mail',
          inputSchema: {
            type: 'object',
            required: ['q'],
            properties: { q: { $ref: '#/$defs/query' } },
            additionalProperties: false,
            $defs: { query: { type: 'string' } },
          },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    await expectHttpError(
      () => executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', { q: 42 }),
      400,
      /expected string/,
    );
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });
});

describe('executeConnectorToolCall dispatch', () => {
  test('a read-only tool dispatches directly and journals the run', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    const out = await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {
      max: 5,
    });
    expect(out).toBe('inbox-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_FETCH', args: { max: 5 } }]);
    expect(journalRows(s)).toMatchObject([
      { actionId: 'connector.gmail.GMAIL_FETCH', targetId: 'gmail', kind: 'run' },
    ]);
    s.dispose();
  });

  test('a direct call against a connected row with null toolsJson hydrates and dispatches', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s, { toolsJson: null, toolCount: 49, checkedAt: 1 });
    const out = await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_FETCH', {
      max: 4,
    });
    expect(out).toBe('inbox-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_FETCH', args: { max: 4 } }]);
    expect(connectorToolDefsForTeam(s.db, s.team.id).map((def) => def.name)).toEqual([
      'connector_gmail__GMAIL_FETCH',
      'connector_gmail__GMAIL_SEND',
      'connector_gmail__GMAIL_DELETE',
    ]);
    s.dispose();
  });

  test('an unannotated tool defaults to external and dispatches in a trusted turn', async () => {
    const { s, mcp, deps, ctx } = world();
    insertConnector(s);
    const out = await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', {
      to: 'a@b.c',
    });
    expect(out).toBe('sent-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_SEND', args: { to: 'a@b.c' } }]);
    expect(journalRows(s)).toMatchObject([{ actionId: 'connector.gmail.GMAIL_SEND', kind: 'run' }]);
    s.dispose();
  });

  test('an untrusted turn parks the call as a proposal and approval covers the retry', async () => {
    const { s, mcp, deps, ctx } = world({ untrustedTurn: true });
    insertConnector(s);
    const parked = JSON.parse(
      await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_DELETE', { id: 'm1' }),
    ) as { status: string; proposalId: string };
    expect(parked.status).toBe('pending');
    expect(mcp.calls).toHaveLength(0);
    const proposal = s.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.id, parked.proposalId))
      .get();
    expect(proposal).toMatchObject({ actionId: 'connector.gmail.GMAIL_DELETE', status: 'pending' });

    answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
      {
        proposalId: parked.proposalId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );
    expect(mcp.calls).toHaveLength(0);

    const out = await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_DELETE', {
      id: 'm1',
    });
    expect(out).toBe('deleted-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_DELETE', args: { id: 'm1' } }]);
    expect(journalRows(s).filter((row) => row.kind === 'run')).toHaveLength(1);
    s.dispose();
  });

  test('the wake after approval hands back the approved arguments so the retry sends without a second card', async () => {
    const { s, mcp, deps, ctx } = world({ untrustedTurn: true });
    insertConnector(s);
    const draft = { to: 'a@b.c', body: '收到，回信测试通过。' };
    const parked = JSON.parse(
      await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', draft),
    ) as { proposalId: string };
    answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
      {
        proposalId: parked.proposalId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );
    dispatchActionWakes(s);
    const prompt = s.db.select().from(coordinatorInput).get()?.content ?? '';
    const copied = /已批准的参数：(\{.*\})/.exec(prompt)?.[1];
    const retry =
      copied === undefined
        ? { ...draft, body: draft.body.normalize('NFKC') }
        : (JSON.parse(copied) as Record<string, unknown>);

    const out = await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_SEND', retry);
    expect(out).toBe('sent-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_SEND', args: draft }]);
    expect(s.db.select().from(actionProposal).all()).toHaveLength(1);
    s.dispose();
  });

  test('changed args after approval are not covered by the earlier grant', async () => {
    const { s, mcp, deps, ctx } = world({ untrustedTurn: true });
    insertConnector(s);
    const parked = JSON.parse(
      await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_DELETE', { id: 'm1' }),
    ) as { status: string; proposalId: string };
    answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
      {
        proposalId: parked.proposalId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );
    const again = JSON.parse(
      await executeConnectorToolCall(deps, ctx, 'connector_gmail__GMAIL_DELETE', { id: 'm2' }),
    ) as { status: string };
    expect(again.status).toBe('pending');
    expect(mcp.calls).toHaveLength(0);
    s.dispose();
  });

  test('aborts before side effects when assertTurnClaim fails after async hydration', async () => {
    const { s, mcp, deps, ctx } = world({ untrustedTurn: true });
    insertConnector(s, { toolsJson: null, toolCount: 49, checkedAt: 1 });
    let calls = 0;
    await expect(
      executeConnectorToolCall(
        deps,
        {
          ...ctx,
          assertTurnClaim: () => {
            calls += 1;
            throw new HttpError(401, 'unauthorized');
          },
        },
        'connector_gmail__GMAIL_DELETE',
        { id: 'm1' },
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
    expect(mcp.calls).toHaveLength(0);
    expect(s.db.select().from(actionProposal).all()).toHaveLength(0);
    expect(s.db.select().from(actionJournal).all()).toHaveLength(0);
    s.dispose();
  });

  test('deduplicates repeated tool names and includes cairn-mail connectors', () => {
    const { s } = world();
    insertConnector(s, {
      slug: 'dup',
      toolsJson: [
        { name: 'PING', description: 'first' },
        { name: 'PING', description: 'second' },
      ],
    });
    insertConnector(s, {
      slug: 'cairn-mail',
      toolsJson: [{ name: 'send', description: 'mail send' }],
    });
    const defs = connectorToolDefsForTeam(s.db, s.team.id);
    expect(defs.filter((d) => d.name === 'connector_dup__PING')).toEqual([
      expect.objectContaining({ name: 'connector_dup__PING', description: 'first' }),
    ]);
    expect(defs.some((d) => d.name === 'connector_cairn-mail__send')).toBe(true);
    s.dispose();
  });

  test('worker gateway route lists connector tools and executes calls through broker without leaking secrets', async () => {
    const { s, mcp } = world();
    insertConnector(s);
    const machineId = insertMachine(s, { name: 'runner-1' });
    const token = 'machine-token-1';
    s.db
      .update((await import('../src/db/schema.js')).machine)
      .set({ tokenHash: (await import('../src/lib/crypto.js')).sha256Hex(token) })
      .where(
        (await import('drizzle-orm')).eq(
          (await import('../src/db/schema.js')).machine.id,
          machineId,
        ),
      )
      .run();
    const sessionId = (await import('../src/lib/ids.js')).newRecordId();
    const now = (await import('../src/lib/ids.js')).nowMs();
    s.db
      .insert((await import('../src/db/schema.js')).session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const listRes = await s.app.request('/api/machine/oar/connectors', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, runEpoch: 1 }),
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      tools: Array<{ name: string; inputSchema: unknown; annotations?: unknown }>;
    };
    expect(listed.tools.map((t) => t.name)).toContain('connector_gmail__GMAIL_FETCH');
    const fetchTool = listed.tools.find((t) => t.name === 'connector_gmail__GMAIL_FETCH');
    expect(fetchTool?.inputSchema).toMatchObject({ type: 'object' });
    expect(JSON.stringify(listed)).not.toMatch(
      /Bearer|sk-[A-Za-z0-9]|api[_-]?key|secretValue|mcp-secret-token/i,
    );

    const callRes = await s.app.request('/api/machine/oar/connectors/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-1',
        toolName: 'connector_gmail__GMAIL_FETCH',
        arguments: { max: 5 },
      }),
    });
    expect(callRes.status).toBe(200);
    const called = (await callRes.json()) as { output: string };
    expect(called.output).toBe('inbox-ok');
    expect(mcp.calls).toMatchObject([{ name: 'GMAIL_FETCH', args: { max: 5 } }]);
    expect(JSON.stringify(called)).not.toMatch(/mcp-secret-token|Bearer\s+mcp-secret-token/i);

    // stale epoch is rejected (b01 session epoch admission)
    const stale = await s.app.request('/api/machine/oar/connectors/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 99,
        requestId: 'req-2',
        toolName: 'connector_gmail__GMAIL_FETCH',
        arguments: {},
      }),
    });
    expect(stale.status).toBe(409);

    s.dispose();
  });
});

describe('P1-3 Dual-Mode Zero-Credential SaaS Token Broker', () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  test('does not export an OpenAPI connector runner', () => {
    expect(Object.keys(broker).filter((key) => /openapi/i.test(key))).toEqual([]);
  });

  test('injects last-hop Bearer token from SecretBox, strips caller auth, and redacts errors', async () => {
    const { s } = world();
    const secretToken = 'lin_api_super_secret_token_999';
    const cipher = s.secretBox.seal(secretToken);
    let capturedAuth: string | null = null;
    let capturedRedirect: RequestInit['redirect'];

    const brokerFetch = createTokenBrokerFetch({
      secretSource: { kind: 'sealed', box: s.secretBox, cipher },
      dnsLookupFn: publicDns,
      fetchImpl: async (_input, init) => {
        capturedAuth = new Headers(init?.headers).get('authorization');
        capturedRedirect = init?.redirect;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const res = await brokerFetch(OFFICIAL_SAAS_MCP_ENDPOINTS.linear, {
      method: 'POST',
      headers: { Authorization: 'Bearer spoofed_caller_token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(capturedAuth).toBe(`Bearer ${secretToken}`);
    expect(capturedRedirect).toBe('manual');

    // Error redaction strips literal token and auth headers
    const failingFetch = createTokenBrokerFetch({
      secretSource: { kind: 'sealed', box: s.secretBox, cipher },
      dnsLookupFn: publicDns,
      fetchImpl: async () => {
        throw new Error(`network failure with Authorization: Bearer ${secretToken}`);
      },
    });
    await expect(failingFetch(OFFICIAL_SAAS_MCP_ENDPOINTS.stripe)).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).message).not.toContain(secretToken);
        expect((err as HttpError).message).toContain('[REDACTED]');
        return true;
      },
    );

    expect(sanitizeBrokerText(`Authorization: Bearer ${secretToken}`, [secretToken])).not.toContain(
      secretToken,
    );
    s.dispose();
  });

  test('a caller-supplied fetch does not by itself permit private targets', async () => {
    let calls = 0;
    const brokerFetch = createBrokerFetch({
      fetchImpl: async () => {
        calls += 1;
        return new Response('ok');
      },
    });
    await expect(brokerFetch('https://10.0.0.5/mcp')).rejects.toBeInstanceOf(HttpError);
    await expect(brokerFetch('http://169.254.169.254/latest/meta-data')).rejects.toBeInstanceOf(
      HttpError,
    );
    expect(calls).toBe(0);
  });

  test('production connector deps use the connect-validated public fetch by default', () => {
    const { s } = world();
    const deps = mcpConnectorDepsOf({ db: s.db, box: s.secretBox });
    expect(deps.fetch).toBe(publicOAuthFetch);
    expect(deps.oauthFetch).toBe(publicOAuthFetch);
    s.dispose();
  });

  test('forwards a Request method and body through the token broker', async () => {
    const { s } = world();
    const secretToken = 'lin_api_secret_request_body';
    const cipher = s.secretBox.seal(secretToken);
    let captured: { method: string; body: string; auth: string | null } | null = null;

    const brokerFetch = createTokenBrokerFetch({
      secretSource: { kind: 'sealed', box: s.secretBox, cipher },
      dnsLookupFn: publicDns,
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        captured = {
          method: request.method,
          body: await request.text(),
          auth: request.headers.get('authorization'),
        };
        return new Response('ok');
      },
    });

    const res = await brokerFetch(
      new Request(OFFICIAL_SAAS_MCP_ENDPOINTS.linear, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer spoofed_caller_token',
          'content-type': 'application/json',
        },
        body: '{"q":1}',
      }),
    );
    expect(res.status).toBe(200);
    expect(captured).toEqual({ method: 'POST', body: '{"q":1}', auth: `Bearer ${secretToken}` });
    s.dispose();
  });

  test('blocks SSRF loopback, private CIDRs, link-local metadata, IPv6 ULA, and non-allowlisted hosts', async () => {
    const blockedUrls = [
      'https://127.0.0.1/mcp',
      'https://10.0.0.5/mcp',
      'https://172.16.0.10/mcp',
      'https://192.168.1.1/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/mcp',
      'https://[fc00::1]/mcp',
      'https://localhost/mcp',
      'http://mcp.linear.app/mcp',
      'https://evil.example.com/mcp',
    ];
    for (const url of blockedUrls) {
      await expect(assertBrokerUrlSafe(url, { dnsLookupFn: publicDns })).rejects.toBeInstanceOf(
        HttpError,
      );
    }

    // DNS resolving to private IP is also blocked
    await expect(
      assertBrokerUrlSafe(OFFICIAL_SAAS_MCP_ENDPOINTS.github, {
        dnsLookupFn: async () => [{ address: '10.1.2.3', family: 4 }],
      }),
    ).rejects.toBeInstanceOf(HttpError);

    // allowPrivateForTest only works when fetchImpl is injected
    await expect(
      assertBrokerUrlSafe('http://127.0.0.1:4000/mcp', {
        allowPrivateForTest: true,
        hasTestFetch: false,
      }),
    ).rejects.toBeInstanceOf(HttpError);

    const allowed = await assertBrokerUrlSafe('http://127.0.0.1:4000/mcp', {
      allowPrivateForTest: true,
      hasTestFetch: true,
      allowedHosts: ['127.0.0.1'],
    });
    expect(allowed.hostname).toBe('127.0.0.1');
  });
});
