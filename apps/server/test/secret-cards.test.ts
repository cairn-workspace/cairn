import { REQUEST_SECRET_TOOL, type SecretCardContent, secretCardOf } from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, secret } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { compactionStateBlock } from '../src/services/conversations/compaction-state.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { readWebSearchConfig } from '../src/services/integrations/web-search.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { postProject } from './helpers.js';

registerChiefHarness();

const SENTINEL = 'secret-sentinel-5384-e1d2c3b4';
const NAME = 'ACME_API_KEY';
const TEAM = { name: NAME, scope: 'team', description: 'The Acme API key.' };
const TAVILY = { name: 'TAVILY_API_KEY', scope: 'team', description: '用来联网搜索' };

function ask(params: Record<string, unknown> = TEAM) {
  const tool = buildCoordinatorMcpTools({
    db: H.s.db,
    store: oarWorkerDispatchOf(H.s.ctx).store,
    machineHub: H.s.machineHub,
    secretBox: H.s.secretBox,
    convHub: H.s.convHub,
    hub: H.s.hub,
    user: H.s.user,
    teamId: H.teamId,
    sessionId: 'coord-secret-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    turnOwnerMessageIds: () => ['owner-msg-1'],
  }).find((item) => item.name === REQUEST_SECRET_TOOL);
  if (tool === undefined) throw new Error('the Coordinator is not offered request_secret');
  return Promise.resolve()
    .then(() => tool.invoke(params))
    .then((result) => result as { requestId: string; status: string });
}

const answer = (body: Record<string, unknown>) =>
  H.s.app.request(`/api/teams/${H.teamId}/secret-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const save = (requestId: string, value: unknown) => answer({ decision: 'save', requestId, value });

const card = (requestId: string): SecretCardContent | null =>
  secretCardOf(
    H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content,
  );
const wakes = () =>
  H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .orderBy(asc(coordinatorInput.createdAt))
    .all()
    .map((row) => row.content);
const stored = (name = NAME) => H.s.db.select().from(secret).where(eq(secret.name, name)).all();

function searchAnswers(status: number) {
  Object.assign(H.s.ctx, {
    webSearchFetch: async () =>
      status === 200
        ? Response.json({ results: [{ url: 'https://e.com', title: 'T', content: 'C' }] })
        : new Response('no', { status }),
  });
}

describe('request_secret puts a card in the conversation', () => {
  test('the call returns at once and the waiting card holds no value', async () => {
    const asked = await ask();
    expect(asked.status).toBe('waiting');
    expect(card(asked.requestId)).toMatchObject({
      status: 'waiting',
      name: NAME,
      projectId: null,
      askedFor: ['owner-msg-1'],
    });
    expect(wakes()).toEqual([]);
  });

  test('asking again for the same secret keeps the one waiting card', async () => {
    const first = await ask();
    expect((await ask()).requestId).toBe(first.requestId);
    expect((await ask(TAVILY)).requestId).not.toBe(first.requestId);
  });

  test('bad parameters are refused without a card', async () => {
    const acme = await postProject(H.s.app, 'acme');
    for (const [params, reason] of [
      [{ ...TEAM, name: 'lower_case' }, /./],
      [{ ...TEAM, name: 'NODE_OPTIONS' }, /reserved/],
      [{ ...TEAM, scope: 'project' }, /projectId is required/],
      [{ ...TEAM, projectId: 'p' }, /not allowed/],
      [{ ...TEAM, description: '' }, /./],
      [{ ...TEAM, scope: 'project', projectId: 'acme' }, new RegExp(`acme \\(id: ${acme}\\)`)],
    ] as const)
      await expect(ask(params)).rejects.toThrow(reason);
    await H.s.app.request(`/api/projects/${acme}/archive`, { method: 'POST' });
    await expect(ask({ ...TEAM, scope: 'project', projectId: acme })).rejects.toThrow(/archived/);
  });

  test('a compacted conversation still knows what it waits for', async () => {
    await ask();
    expect(compactionStateBlock(H.s.db, { teamId: H.teamId, threadId: H.threadId })).toContain(
      NAME,
    );
  });
});

describe('answering the card', () => {
  test('a save seals the trimmed value, settles the card and wakes the Coordinator', async () => {
    const { requestId } = await ask();
    const res = await save(requestId, `  ${SENTINEL}  `);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({ outcome: 'settled', card: { status: 'saved' } });
    const [row] = stored();
    expect(row).toMatchObject({ projectId: null, delivery: 'plaintext' });
    expect(H.s.secretBox.open(row!.valueCipher!)).toBe(SENTINEL);
    expect(card(requestId)?.status).toBe('saved');
    expect(JSON.stringify(card(requestId))).not.toContain(SENTINEL);
    expect(wakes()).toEqual([expect.stringContaining(`The owner saved ${NAME}`)]);
    expect(wakes()[0]).not.toContain(SENTINEL);
  });

  test('the card can be filled after the owner went on talking', async () => {
    const { requestId } = await ask();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'later',
        threadId: H.threadId,
        role: 'user',
        content: '先说别的',
        createdAt: Date.now() + 60_000,
      })
      .run();
    expect((await save(requestId, SENTINEL)).status).toBe(200);
    expect(wakes()).toHaveLength(1);
  });

  test('a declined card wakes the Coordinator and can still be filled', async () => {
    const { requestId } = await ask();
    expect((await answer({ decision: 'cancel', requestId })).status).toBe(200);
    expect(card(requestId)?.status).toBe('declined');
    expect(wakes()[0]).toContain('chose not to provide');
    expect((await answer({ decision: 'cancel', requestId })).status).toBe(409);
    expect((await save(requestId, SENTINEL)).status).toBe(200);
    expect(card(requestId)?.status).toBe('saved');
    expect(wakes()).toHaveLength(2);
  });

  test('replacing a saved value does not wake the Coordinator again', async () => {
    createSecret(
      { db: H.s.db, box: H.s.secretBox },
      { teamId: H.teamId, name: NAME, value: 'old' },
    );
    const [before] = stored();
    const { requestId } = await ask();
    await save(requestId, 'first');
    await save(requestId, 'second');
    const all = stored();
    expect(all.map((row) => row.id)).toEqual([before?.id]);
    expect(H.s.secretBox.open(all[0]!.valueCipher!)).toBe('second');
    expect(wakes()).toHaveLength(1);
  });

  test('a project request saves into that project only', async () => {
    const projectId = await postProject(H.s.app, 'acme');
    const { requestId } = await ask({ ...TEAM, scope: 'project', projectId });
    expect((await save(requestId, SENTINEL)).status).toBe(200);
    expect(stored().map((row) => row.projectId)).toEqual([projectId]);
  });

  test('a value that cannot be a key, or a card that does not exist, stores nothing', async () => {
    const { requestId } = await ask();
    for (const value of ['', '   ', 'x'.repeat(4097), `${SENTINEL}\u0007`, `${SENTINEL}\nx`, 7]) {
      const res = await save(requestId, value);
      expect(res.status, JSON.stringify(value)).toBe(400);
      expect(await res.text()).not.toContain(SENTINEL);
    }
    expect((await save('no-such-card', SENTINEL)).status).toBe(404);
    expect(stored()).toEqual([]);
    expect(card(requestId)?.status).toBe('waiting');
  });
});

describe('a web search key is tried before it is kept', () => {
  test('a key the engine takes is saved, timed and used by searches', async () => {
    searchAnswers(200);
    const { requestId } = await ask(TAVILY);
    expect(card(requestId)?.engine).toBe('tavily');
    await save(requestId, 'tvly-good');
    expect(card(requestId)).toMatchObject({ status: 'saved', check: { ok: true } });
    const config = readWebSearchConfig({ db: H.s.db, box: H.s.secretBox }, H.teamId);
    expect(config.providers.find((p) => p.provider === 'tavily')).toMatchObject({
      configured: true,
      enabled: true,
    });
  });

  test('a key the engine refuses is not saved and the card keeps waiting', async () => {
    searchAnswers(401);
    const { requestId } = await ask(TAVILY);
    const res = await save(requestId, 'tvly-bad');
    expect(await res.json()).toMatchObject({ outcome: 'rejected' });
    expect(stored('TAVILY_API_KEY')).toEqual([]);
    expect(card(requestId)?.status).toBe('waiting');
    expect(wakes()).toEqual([]);
  });

  test('an engine that is down does not keep the owner from saving', async () => {
    searchAnswers(503);
    const { requestId } = await ask(TAVILY);
    await save(requestId, 'tvly-later');
    expect(card(requestId)).toMatchObject({ status: 'saved', check: { ok: false } });
    expect(stored('TAVILY_API_KEY')).toHaveLength(1);
  });
});
