import {
  type AccountSync,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { accountSync, machine as machineTable, team } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-account-sync';
const KEY = 'K'.repeat(43);
const SEALED = { v: 1, epk: 'E'.repeat(43), nonce: 'N'.repeat(16), ct: 'SEALEDPAYLOAD'.repeat(4) };

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const owner = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function signedIn(id: string, identity: string): MachineAccountEntry {
  return { id, label: identity, identity, state: 'signed-in', paused: false };
}

function caps(
  vendor: 'devin' | 'claude',
  accounts: MachineAccountEntry[],
  protocol = RUNNER_PROTOCOL_VERSION,
): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: protocol,
    accounts: { [vendor]: { activeAccountId: accounts[0]?.id ?? null, accounts } },
  };
}

type Reply = 'ok' | 'fail' | 'hold';

interface FakeRunner {
  readonly id: string;
  readonly events: MachineStreamEvent[];
  post(body: Record<string, unknown>): Promise<Response>;
  presence(capabilities: MachineCapabilities): Promise<Response>;
  confirm(requestId: string): Promise<Response>;
  reply: { asTarget: Reply; asHolder: Reply };
}

function runner(s: TestServer, name: string, capabilities: MachineCapabilities): FakeRunner {
  const id = insertMachine(s, { name, capabilities });
  const token = `machine-token-${name}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, id))
    .run();
  const machineRequest = async (path: string, body: unknown): Promise<Response> =>
    await s.app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const fake: FakeRunner = {
    id,
    events: [],
    post: (body) => machineRequest('/api/machine/accounts/sync/event', body),
    presence: (capabilities) => machineRequest('/api/machine/presence', { capabilities }),
    confirm: (requestId) =>
      machineRequest(`/api/machine/accounts/change/${requestId}`, {
        connectionId: s.machineHub.connectionId(id),
        result: { status: 'done' },
      }),
    reply: { asTarget: 'ok', asHolder: 'ok' },
  };
  const release = s.machineHub.subscribeMachine(s.team.id, id, (ev) => {
    fake.events.push(ev);
    void respond(fake, ev);
  });
  disposables.push(release);
  return fake;
}

async function respond(fake: FakeRunner, ev: MachineStreamEvent): Promise<void> {
  if (ev.type === 'machine.account.sync.prepare' && fake.reply.asTarget !== 'hold') {
    await fake.post(
      fake.reply.asTarget === 'ok'
        ? { kind: 'key', transferId: ev.transferId, publicKey: KEY }
        : { kind: 'failed', transferId: ev.transferId, failure: 'check-failed' },
    );
  } else if (ev.type === 'machine.account.sync.export' && fake.reply.asHolder !== 'hold') {
    await fake.post(
      fake.reply.asHolder === 'ok'
        ? { kind: 'sealed', transferId: ev.transferId, sealed: SEALED }
        : { kind: 'failed', transferId: ev.transferId, failure: 'source-signed-out' },
    );
  } else if (ev.type === 'machine.account.sync.import') {
    await fake.post({ kind: 'imported', transferId: ev.transferId });
  } else if (ev.type === 'machine.account.delete' && ev.requestId !== undefined) {
    await fake.confirm(ev.requestId);
  }
}

function boot(logs?: string[]): TestServer {
  const s = bootServer({
    authToken: OWNER_TOKEN,
    ...(logs !== undefined
      ? { logger: pino({ level: 'trace' }, { write: (line: string) => logs.push(line) }) }
      : {}),
  });
  disposables.push(() => s.dispose());
  return s;
}

async function startSync(
  s: TestServer,
  body: {
    vendor?: string;
    sourceMachineId: string;
    accountId: string;
    targetMachineIds: string[];
    auto?: boolean;
  },
) {
  return s.app.request(`/api/teams/${s.team.id}/account-syncs`, {
    method: 'POST',
    headers: owner,
    body: JSON.stringify({ vendor: 'devin', auto: false, ...body }),
  });
}

async function syncs(s: TestServer): Promise<AccountSync[]> {
  const res = await s.app.request(`/api/teams/${s.team.id}/account-syncs`, { headers: owner });
  return ((await res.json()) as { syncs: AccountSync[] }).syncs;
}

const prepares = (fake: FakeRunner) =>
  fake.events.filter((ev) => ev.type === 'machine.account.sync.prepare').length;

describe('account sync to other runners', () => {
  test('refuses a runner from another team and a retired runner', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', 'me@example.com')]));
    s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
    const foreign = runner(s, 'foreign', caps('devin', []));
    s.db
      .update(machineTable)
      .set({ teamId: 'other-team' })
      .where(eq(machineTable.id, foreign.id))
      .run();
    const retired = runner(s, 'retired', caps('devin', []));
    s.db.update(machineTable).set({ retiredAt: 1 }).where(eq(machineTable.id, retired.id)).run();

    for (const target of [foreign, retired]) {
      const res = await startSync(s, {
        sourceMachineId: source.id,
        accountId: 'dev_a',
        targetMachineIds: [target.id],
      });
      expect(res.status).toBe(404);
      expect(prepares(target)).toBe(0);
    }
    const fromForeign = await startSync(s, {
      sourceMachineId: foreign.id,
      accountId: 'dev_a',
      targetMachineIds: [],
    });
    expect(fromForeign.status).toBe(404);
    expect(await syncs(s)).toEqual([]);
  });

  test('copies through the relay and keeps nothing sealed in the database or logs', async () => {
    const logs: string[] = [];
    const s = boot(logs);
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', 'me@example.com')]));
    const target = runner(s, 'tgt', caps('devin', []));

    const res = await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [target.id],
    });
    expect(res.status).toBe(202);
    await settle();

    const exportEvent = source.events.find((ev) => ev.type === 'machine.account.sync.export');
    expect(exportEvent).toMatchObject({
      accountId: 'dev_a',
      targetMachineId: target.id,
      targetKey: KEY,
    });
    const importEvent = target.events.find((ev) => ev.type === 'machine.account.sync.import');
    expect(importEvent).toMatchObject({ accountId: 'dev_a', sealed: SEALED });
    expect((await syncs(s))[0]?.targets).toEqual([{ hostId: target.id, state: 'completed' }]);

    const stored = JSON.stringify(s.db.select().from(accountSync).all());
    expect(stored).not.toContain(SEALED.ct);
    expect(logs.join('\n')).not.toContain(SEALED.ct);
  });

  test('only the target may post the key and only the holder may post the sealed payload', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', 'me@example.com')]));
    const target = runner(s, 'tgt', caps('devin', []));
    const bystander = runner(s, 'other', caps('devin', []));
    target.reply.asTarget = 'hold';
    source.reply.asHolder = 'hold';

    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [target.id],
    });
    await settle();
    const prepare = target.events.find((ev) => ev.type === 'machine.account.sync.prepare');
    const transferId = prepare?.type === 'machine.account.sync.prepare' ? prepare.transferId : '';
    expect(transferId).not.toBe('');

    expect((await bystander.post({ kind: 'key', transferId, publicKey: KEY })).status).toBe(404);
    expect((await source.post({ kind: 'key', transferId, publicKey: KEY })).status).toBe(404);
    expect(source.events.some((ev) => ev.type === 'machine.account.sync.export')).toBe(false);

    expect((await target.post({ kind: 'key', transferId, publicKey: KEY })).status).toBe(200);
    expect((await bystander.post({ kind: 'sealed', transferId, sealed: SEALED })).status).toBe(404);
    expect((await target.post({ kind: 'sealed', transferId, sealed: SEALED })).status).toBe(404);
    expect(target.events.some((ev) => ev.type === 'machine.account.sync.import')).toBe(false);
    expect((await source.post({ kind: 'sealed', transferId, sealed: SEALED })).status).toBe(200);
    expect(target.events.some((ev) => ev.type === 'machine.account.sync.import')).toBe(true);
  });

  test('a partial failure retries only the runner that failed', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', 'me@example.com')]));
    const good = runner(s, 'good', caps('devin', []));
    const bad = runner(s, 'bad', caps('devin', []));
    bad.reply.asTarget = 'fail';

    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [good.id, bad.id],
    });
    await settle();
    const [sync] = await syncs(s);
    expect(sync?.targets).toEqual(
      expect.arrayContaining([
        { hostId: good.id, state: 'completed' },
        { hostId: bad.id, state: 'failed', failure: 'check-failed' },
      ]),
    );

    bad.reply.asTarget = 'ok';
    const retry = await s.app.request(`/api/teams/${s.team.id}/account-syncs/${sync?.id}/retry`, {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ machineIds: [good.id, bad.id] }),
    });
    expect(retry.status).toBe(202);
    await settle();
    expect(prepares(good)).toBe(1);
    expect(prepares(bad)).toBe(2);
    expect((await syncs(s))[0]?.targets).toEqual(
      expect.arrayContaining([
        { hostId: good.id, state: 'completed' },
        { hostId: bad.id, state: 'completed' },
      ]),
    );
  });

  test('removing the account from one runner leaves the others and auto does not add it back', async () => {
    const s = boot();
    const who = 'me@example.com';
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', who)]));
    const one = runner(s, 'one', caps('devin', []));
    const two = runner(s, 'two', caps('devin', []));

    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [one.id, two.id],
      auto: true,
    });
    await settle();
    await one.presence(caps('devin', [signedIn('dev_a', who)]));
    await two.presence(caps('devin', [signedIn('dev_a', who)]));

    const removed = await s.app.request(
      `/api/teams/${s.team.id}/machines/${one.id}/accounts/devin/dev_a`,
      { method: 'DELETE', headers: owner },
    );
    expect(removed.status).toBe(200);
    await one.presence(caps('devin', []));
    await settle();

    const [sync] = await syncs(s);
    expect(sync?.targets).toEqual([{ hostId: two.id, state: 'completed' }]);
    expect(prepares(one)).toBe(1);
  });

  test('auto adds a runner that joins later, copied from a runner that has the account', async () => {
    const s = boot();
    const who = 'me@example.com';
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', who)]));
    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [],
      auto: true,
    });

    const late = runner(s, 'late', caps('devin', []));
    await late.presence(caps('devin', []));
    await settle();

    expect(prepares(late)).toBe(1);
    expect((await syncs(s))[0]?.targets).toEqual([{ hostId: late.id, state: 'completed' }]);
  });

  test('a runner whose copy of the account has expired gets it renewed in place', async () => {
    const s = boot();
    const who = 'me@example.com';
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', who)]));
    const stale = runner(
      s,
      'stale',
      caps('devin', [{ ...signedIn('dev_old', who), state: 'expired' }]),
    );

    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [stale.id],
    });
    await settle();

    expect(stale.events.find((ev) => ev.type === 'machine.account.sync.import')).toMatchObject({
      accountId: 'dev_old',
    });
  });

  test('an outdated runner is marked outdated and sent nothing', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('devin', [signedIn('dev_a', 'me@example.com')]));
    const old = runner(s, 'old', caps('devin', [], 6));

    await startSync(s, {
      sourceMachineId: source.id,
      accountId: 'dev_a',
      targetMachineIds: [old.id],
    });
    await settle();

    expect(prepares(old)).toBe(0);
    expect((await syncs(s))[0]?.targets).toEqual([
      { hostId: old.id, state: 'failed', failure: 'runner-outdated' },
    ]);
  });

  test('Claude authorizes once on the source, then the source serves a runner that joins later', async () => {
    const s = boot();
    const who = 'me@example.com';
    const source = runner(s, 'src', caps('claude', [signedIn('cl_a', who)]));
    const target = runner(s, 'tgt', caps('claude', []));

    await startSync(s, {
      vendor: 'claude',
      sourceMachineId: source.id,
      accountId: 'cl_a',
      targetMachineIds: [target.id],
      auto: true,
    });
    await settle();
    const start = source.events.find((ev) => ev.type === 'machine.account.sync.authorize.start');
    expect(start).toMatchObject({ accountId: 'cl_a' });
    expect(prepares(target)).toBe(0);
    const authorizeId =
      start?.type === 'machine.account.sync.authorize.start' ? start.authorizeId : '';

    const url = 'https://claude.ai/oauth/authorize?code=true&state=abc';
    expect(
      (await source.post({ kind: 'authorize-url', authorizeId, url: 'javascript:alert(1)' }))
        .status,
    ).toBe(400);
    await source.post({ kind: 'authorize-url', authorizeId, url });
    expect((await syncs(s))[0]?.authorize).toEqual({ url });

    const code = await s.app.request(
      `/api/teams/${s.team.id}/account-syncs/${(await syncs(s))[0]?.id}/code`,
      { method: 'POST', headers: owner, body: JSON.stringify({ code: 'PASTED-CODE-1' }) },
    );
    expect(code.status).toBe(200);
    expect(source.events.at(-1)).toMatchObject({
      type: 'machine.account.sync.authorize.code',
      code: 'PASTED-CODE-1',
    });

    await source.post({ kind: 'authorized', authorizeId });
    await settle();
    expect(prepares(target)).toBe(1);
    const [done] = await syncs(s);
    expect(done?.authorize).toBeUndefined();
    expect(done?.targets).toEqual([{ hostId: target.id, state: 'completed' }]);

    const late = runner(s, 'late', caps('claude', []));
    await late.presence(caps('claude', []));
    await settle();
    expect(prepares(late)).toBe(1);
    expect(
      source.events.filter((ev) => ev.type === 'machine.account.sync.authorize.start'),
    ).toHaveLength(1);
  });

  test('cancelling the Claude authorization stops it on the source and the runners ask for it again', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('claude', [signedIn('cl_a', 'me@example.com')]));
    const target = runner(s, 'tgt', caps('claude', []));
    await startSync(s, {
      vendor: 'claude',
      sourceMachineId: source.id,
      accountId: 'cl_a',
      targetMachineIds: [target.id],
      auto: true,
    });
    await settle();
    const start = source.events.find((ev) => ev.type === 'machine.account.sync.authorize.start');
    const authorizeId =
      start?.type === 'machine.account.sync.authorize.start' ? start.authorizeId : '';
    await source.post({
      kind: 'authorize-url',
      authorizeId,
      url: 'https://claude.ai/oauth/authorize?code=true&state=abc',
    });

    const syncId = (await syncs(s))[0]?.id;
    const cancel = await s.app.request(`/api/teams/${s.team.id}/account-syncs/${syncId}/cancel`, {
      method: 'POST',
      headers: owner,
    });
    expect(cancel.status).toBe(200);
    expect(source.events.at(-1)).toEqual({
      type: 'machine.account.sync.authorize.cancel',
      authorizeId,
    });
    const [after] = await syncs(s);
    expect(after?.authorize).toBeUndefined();
    expect(after?.targets).toEqual([
      { hostId: target.id, state: 'failed', failure: 'needs-authorize' },
    ]);
    expect((await source.post({ kind: 'authorized', authorizeId })).status).toBe(404);
    expect(prepares(target)).toBe(0);
  });

  test('a Claude runner that joins before anyone authorized needs authorization', async () => {
    const s = boot();
    const source = runner(s, 'src', caps('claude', [signedIn('cl_a', 'me@example.com')]));
    await startSync(s, {
      vendor: 'claude',
      sourceMachineId: source.id,
      accountId: 'cl_a',
      targetMachineIds: [],
      auto: true,
    });
    const late = runner(s, 'late', caps('claude', []));
    await late.presence(caps('claude', []));
    await settle();

    const [sync] = await syncs(s);
    expect(sync?.targets).toEqual([
      { hostId: late.id, state: 'failed', failure: 'needs-authorize' },
    ]);
    const retry = await s.app.request(`/api/teams/${s.team.id}/account-syncs/${sync?.id}/retry`, {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ machineIds: [late.id] }),
    });
    expect(await retry.json()).toEqual({ ok: true, authorizing: true });
    expect(source.events.some((ev) => ev.type === 'machine.account.sync.authorize.start')).toBe(
      true,
    );
  });
});
