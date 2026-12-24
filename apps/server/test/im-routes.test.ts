import type { ImPlatform } from '@cairn/shared';
import { imDiagnosticsResponseSchema } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { createImService, type ImService } from '../src/services/im/core.js';
import { ImSendError } from '../src/services/im/errors.js';
import { setImRuntime } from '../src/services/im/runtime.js';
import { createSlackAdapter } from '../src/services/im/slack.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImInboundMessage,
  ImOutboundMessage,
} from '../src/services/im/types.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import { ConversationStreamHub, TeamStreamHub } from '../src/services/system/events.js';
import { bootServer, req, type TestServer } from './helpers.js';

const sessions: { handlers: ImConnectionHandlers; sent: ImOutboundMessage[] }[] = [];

const slackAdapterFake: ImAdapter = {
  platform: 'slack',
  check: async (fields) =>
    fields.appToken === 'bad-app' || fields.botToken === 'bad-bot'
      ? { ok: false, reason: 'slack refused the tokens' }
      : { ok: true, accountLabel: 'Cairn HQ' },
  connect: async (_fields, handlers, _env) => {
    const session = { handlers, sent: [] as ImOutboundMessage[] };
    sessions.push(session);
    return {
      send: async (msg) => {
        session.sent.push(msg);
      },
      stop: async () => {},
    };
  },
};

const wechatWaits = new Map<
  string,
  { status: 'pending' | 'expired' } | { status: 'done'; fields: Record<string, string> }
>();
let wechatLoginSeq = 0;

const wechatAdapterFake: ImAdapter = {
  platform: 'wechat',
  check: async (fields) => ({
    ok: true,
    accountLabel: `WeChat ${fields.ilinkBotId ?? 'bot'}`,
  }),
  connect: async (_fields, handlers, _env) => {
    const session = { handlers, sent: [] as ImOutboundMessage[] };
    sessions.push(session);
    return {
      send: async (msg) => {
        session.sent.push(msg);
      },
      stop: async () => {},
    };
  },
  loginStart: async (env) => {
    wechatLoginSeq += 1;
    return {
      loginId: `wx_route_${wechatLoginSeq}`,
      qr: 'https://ilink.example/q/ABC',
      expiresAt: env.now() + 300_000,
    };
  },
  loginWait: async (loginId) => wechatWaits.get(loginId) ?? { status: 'pending' },
};

const env: ImEnv = {
  fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
  now: () => Date.now(),
  sleep: async () => {},
  connectSocket: () => {
    throw new Error('offline');
  },
};

let seq = 0;
const inbound = (senderId: string): ImInboundMessage => {
  seq += 1;
  return {
    chat: { key: '777', kind: 'direct', title: null },
    sender: { id: senderId, name: 'Ian' },
    text: 'hello',
    images: [],
    files: [],
    messageId: `r-${seq}`,
    mentioned: false,
  };
};

let s: TestServer;
let service: ImService;
let teamId: string;
let attachmentsDir = '';
let reposDir = '';
let dirs: string[] = [];

let adapters: Partial<Record<ImPlatform, ImAdapter>>;

beforeEach(() => {
  sessions.length = 0;
  wechatWaits.clear();
  attachmentsDir = makeTestTempDir('im-att-');
  reposDir = makeTestTempDir('im-repos-');
  dirs = [attachmentsDir, reposDir];
  const db = openMemoryDb();
  const seeded = seed(db);
  teamId = seeded.team.id;
  adapters = { slack: slackAdapterFake };
  service = createImService({
    db,
    hub: new TeamStreamHub(),
    machineHub: new MachineWakeHub(),
    convHub: new ConversationStreamHub(),
    box: createEphemeralSecretBox(),
    user: seeded.user,
    env,
    attachmentsDir,
    reposDir,
    adapters,
  });
  setImRuntime(service.runtime);
  s = bootServer({ db, im: service, vapidKeys: null });
});

afterEach(() => {
  setImRuntime(null);
  void service.shutdown();
  for (const dir of dirs) releaseTestTempDir(dir);
});

describe('im routes', () => {
  test('create, list and delete a slack connection', async () => {
    const created = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
      botToken: 'xoxb-good',
    });
    expect(created.status).toBe(200);
    const { connection } = (await created.json()) as {
      connection: { id: string; accountLabel: string; status: string };
    };
    expect(connection.accountLabel).toBe('Cairn HQ');

    const listed = await req(s.app, 'GET', `/api/teams/${teamId}/im/connections`);
    const { connections } = (await listed.json()) as { connections: { id: string }[] };
    expect(connections.map((row) => row.id)).toContain(connection.id);

    const deleted = await req(
      s.app,
      'DELETE',
      `/api/teams/${teamId}/im/connections/${connection.id}`,
    );
    expect(deleted.status).toBe(200);
    const listedAfter = await req(s.app, 'GET', `/api/teams/${teamId}/im/connections`);
    const body = (await listedAfter.json()) as { connections: unknown[] };
    expect(body.connections).toHaveLength(0);
  });

  test('a refused credential returns 400 and stores nothing', async () => {
    const res = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'bad-app',
      botToken: 'xoxb-good',
    });
    expect(res.status).toBe(400);
    const listed = await req(s.app, 'GET', `/api/teams/${teamId}/im/connections`);
    const { connections } = (await listed.json()) as { connections: unknown[] };
    expect(connections).toHaveLength(0);
  });

  test('pairing requests list, approve and reject', async () => {
    await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
      botToken: 'xoxb-good',
    });
    sessions[0]?.handlers.onMessage(inbound('55'));
    sessions[0]?.handlers.onMessage(inbound('66'));

    const listed = await req(s.app, 'GET', `/api/teams/${teamId}/im/pairing-requests`);
    const { requests } = (await listed.json()) as {
      requests: { id: string; senderId: string; status: string }[];
    };
    expect(requests).toHaveLength(2);

    const approveId = requests.find((row) => row.senderId === '66')!.id;
    const approved = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/${approveId}/approve`,
    );
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { request: { status: string } }).request.status).toBe(
      'approved',
    );

    const rejectId = requests.find((row) => row.senderId === '55')!.id;
    const rejected = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/${rejectId}/reject`,
    );
    expect(rejected.status).toBe(200);
    expect(((await rejected.json()) as { request: { status: string } }).request.status).toBe(
      'rejected',
    );

    const again = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/${rejectId}/approve`,
    );
    expect(again.status).toBe(409);
  });

  test('approves a pairing request by code and consumes the code', async () => {
    await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
      botToken: 'xoxb-good',
    });
    sessions[0]?.handlers.onMessage(inbound('77'));
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));

    const code = /\(([A-Z2-9]{8})\)/.exec(sessions[0]?.sent[0]?.text ?? '')?.[1] ?? '';
    expect(code).toMatch(/^[A-Z2-9]{8}$/);

    const approved = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/approve-code`,
      { code },
    );
    expect(approved.status).toBe(200);
    const body = (await approved.json()) as { request: { status: string; senderId: string } };
    expect(body.request.status).toBe('approved');
    expect(body.request.senderId).toBe('77');

    const again = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/approve-code`,
      { code },
    );
    expect(again.status).toBe(404);

    const invalid = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/approve-code`,
      { code: 'nope' },
    );
    expect(invalid.status).toBe(400);
  });

  test('create a slack connection with app and bot tokens', async () => {
    adapters.slack = slackAdapterFake;
    const created = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
      botToken: 'xoxb-good',
    });
    expect(created.status).toBe(200);
    const { connection } = (await created.json()) as {
      connection: { platform: string; accountLabel: string };
    };
    expect(connection.platform).toBe('slack');
    expect(connection.accountLabel).toBe('Cairn HQ');

    const refused = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'bad-app',
      botToken: 'xoxb-good',
    });
    expect(refused.status).toBe(400);

    const malformed = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
    });
    expect(malformed.status).toBe(400);
  });

  test('another team sees nothing', async () => {
    const res = await req(s.app, 'GET', `/api/teams/other-team/im/connections`);
    expect(res.status).toBe(404);
  });

  test('deciding a missing request returns 404', async () => {
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${teamId}/im/pairing-requests/missing/approve`,
    );
    expect(res.status).toBe(404);
  });

  test('wechat qr login starts, waits and creates the connection on confirm', async () => {
    adapters.wechat = wechatAdapterFake;
    const start = await req(s.app, 'POST', `/api/teams/${teamId}/im/wechat/login`);
    expect(start.status).toBe(200);
    const login = (await start.json()) as {
      loginId: string;
      qr?: string;
      expiresAt: number;
    };
    expect(login.qr).toBe('https://ilink.example/q/ABC');
    expect(login.expiresAt).toBeGreaterThan(Date.now());

    const pending = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/wechat/login/${login.loginId}`,
    );
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ status: 'pending' });

    wechatWaits.set(login.loginId, {
      status: 'done',
      fields: {
        token: 'BOT-TOKEN',
        ilinkBotId: 'bot@im.bot',
        ilinkUserId: 'scanner@im.wechat',
        baseUrl: 'https://ilink.example/',
      },
    });
    const done = await req(s.app, 'GET', `/api/teams/${teamId}/im/wechat/login/${login.loginId}`);
    expect(done.status).toBe(200);
    const body = (await done.json()) as {
      status: string;
      connection: { platform: string; pairedSenders: { id: string }[] };
    };
    expect(body.status).toBe('done');
    expect(body.connection.platform).toBe('wechat');
    expect(body.connection.pairedSenders.map((sender) => sender.id)).toEqual(['scanner@im.wechat']);

    const listed = await req(s.app, 'GET', `/api/teams/${teamId}/im/connections`);
    const { connections } = (await listed.json()) as {
      connections: { platform: string }[];
    };
    expect(connections.map((row) => row.platform)).toEqual(['wechat']);
  });

  test('wechat login reports expired and is a 400 without the adapter', async () => {
    const missing = await req(s.app, 'POST', `/api/teams/${teamId}/im/wechat/login`);
    expect(missing.status).toBe(400);
    const missingPoll = await req(s.app, 'GET', `/api/teams/${teamId}/im/wechat/login/wx_route_0`);
    expect(missingPoll.status).toBe(400);

    adapters.wechat = wechatAdapterFake;
    const start = await req(s.app, 'POST', `/api/teams/${teamId}/im/wechat/login`);
    const login = (await start.json()) as { loginId: string };
    wechatWaits.set(login.loginId, { status: 'expired' });
    const expired = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/wechat/login/${login.loginId}`,
    );
    expect(await expired.json()).toEqual({ status: 'expired' });
  });

  test('retired telegram and imessage connect routes return 404', async () => {
    const tg = await req(s.app, 'POST', `/api/teams/${teamId}/im/telegram`, {
      botToken: 'good-token',
    });
    expect(tg.status).toBe(404);
    const imsg = await req(s.app, 'POST', `/api/teams/${teamId}/im/imessage`, {
      machineId: 'm-1',
    });
    expect(imsg.status).toBe(404);
  });

  test('diagnostics endpoint requires auth and owns team scope', async () => {
    const authed = bootServer({ db: s.db, im: service, authToken: 'diag-token', vapidKeys: null });
    const unauth = await req(authed.app, 'GET', `/api/teams/${teamId}/im/diagnostics`);
    expect(unauth.status).toBe(401);

    const otherTeam = await req(s.app, 'GET', `/api/teams/other-team/im/diagnostics`);
    expect(otherTeam.status).toBe(404);

    const okTeam = await req(s.app, 'GET', `/api/teams/${teamId}/im/diagnostics`);
    expect(okTeam.status).toBe(200);
    expect(imDiagnosticsResponseSchema.parse(await okTeam.json())).toEqual({ events: [] });
  });

  const connectDiagSlack = async () => {
    let failSend = false;
    adapters.slack = {
      platform: 'slack',
      check: async () => ({ ok: true, accountLabel: 'Cairn Diag' }),
      connect: async (_fields, handlers) => {
        const session = { handlers, sent: [] as ImOutboundMessage[] };
        sessions.push(session);
        return {
          send: async (msg) => {
            if (failSend) {
              throw new ImSendError('permanent', 'channel_not_found xoxb-secret-send-99999999');
            }
            session.sent.push(msg);
          },
          react: async () => {
            throw new Error('missing_scope xapp-secret-react-88888888');
          },
          stop: async () => {},
        };
      },
    };
    const res = await req(s.app, 'POST', `/api/teams/${teamId}/im/slack`, {
      appToken: 'xapp-good',
      botToken: 'xoxb-good',
    });
    const { connection } = (await res.json()) as { connection: { id: string } };
    const session = sessions.at(-1);
    if (session === undefined) throw new Error('missing slack session');
    session.handlers.onStatus('ready');
    return {
      connId: connection.id,
      session,
      setFailSend: (value: boolean) => {
        failSend = value;
      },
    };
  };

  test('diagnostics filters by connId, respects fractional/bounded limits, and caps at 50', async () => {
    const slack = await connectDiagSlack();
    adapters.wechat = wechatAdapterFake;

    await req(s.app, 'POST', `/api/teams/${teamId}/im/wechat/login`);
    const wxStart = await req(s.app, 'POST', `/api/teams/${teamId}/im/wechat/login`);
    const wxLogin = (await wxStart.json()) as { loginId: string };
    wechatWaits.set(wxLogin.loginId, {
      status: 'done',
      fields: {
        token: 'BOT-TOKEN',
        ilinkBotId: 'bot2@im.bot',
        ilinkUserId: 'scanner2@im.wechat',
        baseUrl: 'https://ilink.example/',
      },
    });
    const wxDone = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/wechat/login/${wxLogin.loginId}`,
    );
    const { connection: wxConn } = (await wxDone.json()) as { connection: { id: string } };
    sessions[1]?.handlers.onStatus('ready', 'initial-wx');

    const slackResDiag = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/diagnostics?connId=${slack.connId}`,
    );
    expect(slackResDiag.status).toBe(200);
    const slackParsed = imDiagnosticsResponseSchema.parse(await slackResDiag.json());
    expect(slackParsed.events.length).toBeGreaterThan(0);
    expect(slackParsed.events.every((ev) => ev.connId === slack.connId)).toBe(true);

    for (let i = 0; i < 60; i += 1) {
      sessions[1]?.handlers.onStatus(i % 2 === 0 ? 'ready' : 'degraded', `tick-${i}`);
    }

    const allRes = await req(s.app, 'GET', `/api/teams/${teamId}/im/diagnostics`);
    expect(allRes.status).toBe(200);
    const allParsed = imDiagnosticsResponseSchema.parse(await allRes.json());
    expect(allParsed.events).toHaveLength(50);

    const fractionalLimit = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/diagnostics?limit=0.5`,
    );
    expect(imDiagnosticsResponseSchema.parse(await fractionalLimit.json()).events).toHaveLength(50);

    const wxLimited = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/diagnostics?connId=${wxConn.id}&limit=2`,
    );
    expect(wxLimited.status).toBe(200);
    const wxParsed = imDiagnosticsResponseSchema.parse(await wxLimited.json());
    expect(wxParsed.events).toHaveLength(2);
    expect(wxParsed.events.map((ev) => ev.detail)).toEqual(['tick-59', 'tick-58']);

    const unknownConn = await req(
      s.app,
      'GET',
      `/api/teams/${teamId}/im/diagnostics?connId=missing-conn`,
    );
    expect(await unknownConn.json()).toEqual({ events: [] });
  });

  test('diagnostics records slack inbound, react_error, outbound_ok, outbound_error without secret or body leaks', async () => {
    const slack = await connectDiagSlack();

    slack.session.handlers.onMessage({
      ...inbound('sender-1'),
      text: 'top secret user body sk-1234567890123456789012345',
      messageId: 'm-1',
    });
    const listedReq = await req(s.app, 'GET', `/api/teams/${teamId}/im/pairing-requests`);
    const { requests } = (await listedReq.json()) as { requests: { id: string }[] };
    await req(s.app, 'POST', `/api/teams/${teamId}/im/pairing-requests/${requests[0]!.id}/approve`);

    slack.session.handlers.onMessage({
      ...inbound('sender-1'),
      text: 'top secret second message',
      messageId: 'm-2',
    });

    slack.setFailSend(true);
    slack.session.handlers.onAction?.({
      chat: { key: '777', kind: 'direct', title: null },
      sender: { id: 'sender-1', name: 'Ian' },
      value: 'imcb:missing:0',
      messageId: 'act-1',
    });
    slack.session.handlers.onMessage({
      ...inbound('sender-1'),
      text: 'stop',
      messageId: 'm-3',
    });

    const diag = await vi.waitFor(async () => {
      const diagRes = await req(s.app, 'GET', `/api/teams/${teamId}/im/diagnostics`);
      expect(diagRes.status).toBe(200);
      const parsed = imDiagnosticsResponseSchema.parse(await diagRes.json());
      const kinds = new Set(parsed.events.map((ev) => ev.kind));
      expect(kinds).toContain('react_error');
      expect(kinds).toContain('outbound_ok');
      expect(kinds).toContain('outbound_error');
      return parsed;
    });

    const raw = JSON.stringify(diag);
    expect(raw).not.toContain('top secret user body');
    expect(raw).not.toContain('top secret second message');
    expect(raw).not.toContain('xoxb-secret-send-99999999');
    expect(raw).not.toContain('xapp-secret-react-88888888');
    expect(raw).not.toContain('sk-1234567890123456789012345');

    const kinds = new Set(diag.events.map((ev) => ev.kind));
    expect(kinds).toContain('status');
    expect(kinds).toContain('inbound');
    expect(kinds).toContain('action');
    const reactErr = diag.events.find((ev) => ev.kind === 'react_error');
    expect(reactErr?.connId).toBe(slack.connId);
    expect(reactErr?.detail).toContain('missing_scope');
    expect(reactErr?.detail).toContain('[REDACTED]');
    const sendErr = diag.events.find((ev) => ev.kind === 'outbound_error');
    expect(sendErr?.detail).toContain('channel_not_found');
    expect(sendErr?.detail).toContain('[REDACTED]');
  });

  test('slack adapter surfaces reactions.add failure instead of swallowing it', async () => {
    const slack = createSlackAdapter({
      createApp: () => ({
        app: {
          client: {
            auth: { test: async () => ({ ok: true, user_id: 'U1' }) },
            users: { info: async () => ({}) },
            chat: {
              postMessage: async () => ({ ts: '1' }),
              update: async () => ({}),
              delete: async () => ({}),
            },
            reactions: {
              add: async () => {
                throw Object.assign(new Error('slack reactions.add: missing_scope'), {
                  statusCode: 200,
                  data: { error: 'missing_scope' },
                });
              },
              remove: async () => ({}),
            },
          },
          event: () => {},
          action: () => {},
          start: async () => {},
          stop: async () => {},
        },
      }),
    });
    const session = await slack.connect(
      { appToken: 'xapp-good', botToken: 'xoxb-good' },
      { onMessage: () => {}, onStatus: () => {} },
      env,
      { connId: 'c1', locale: 'en' },
    );
    await expect(session.react?.('C1', '1.1', 'eyes', 'add')).rejects.toThrow(/missing_scope/);
    await session.stop();
  });
});
