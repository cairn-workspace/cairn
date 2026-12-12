import { createHash } from 'node:crypto';
import { chiefIdFormat } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  beginAgentBrowserActivity,
  pinAgentBrowserComputer,
} from '../src/services/agent-browser-computer.js';
import { markPresence } from '../src/services/machines.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

// agent-browser closes a browser left idle for an hour. Its computer stayed `running`, so the 电脑 tab kept offering
// 浏览器 and opening a stream the runner could only close at once (prod 12-12: the Mac mini's relay closed with 1005
// after under a second, every time). The runner now lists the sessions open on it and the server follows that list.

let s: TestServer;
afterEach(() => s?.dispose());

// The runner names a session as agent-browser's `--session`: the browser scope (`chief:<id>`) hashed.
const sessionOf = (chiefId: string) =>
  `cairn-${createHash('sha1').update(`chief:${chiefId}`).digest('hex').slice(0, 10)}`;

function setup() {
  s = bootServer();
  const machineId = insertMachine(s, {
    name: 'mini',
    capabilities: { mcpServers: [], skills: [] },
  });
  const chiefId = chiefIdFormat(s.user.id, s.team.id);
  pinAgentBrowserComputer(s.db, s.team.id, chiefId, machineId);
  const events: string[] = [];
  s.hub.subscribe(s.team.id, {
    send: async (payload) => {
      events.push((payload as { type: string }).type);
    },
  });
  const presence = (openBrowsers?: string[]) =>
    markPresence(
      {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        machineHub: s.machineHub,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      machineId,
      { capabilities: { mcpServers: [], skills: [], ...(openBrowsers ? { openBrowsers } : {}) } },
    );
  const browserState = async () => {
    const res = await req(s.app, 'GET', '/api/computers');
    const body = (await res.json()) as { computers: { kind: string; state: string }[] };
    return body.computers.find((c) => c.kind === 'browser')?.state;
  };
  return { machineId, chiefId, events, presence, browserState };
}

describe('the Coordinator browser follows the sessions its runner has open', () => {
  test('a browser its runner no longer has open stops, and starts again once the runner lists it', async () => {
    const { chiefId, events, presence, browserState } = setup();
    expect(await browserState()).toBe('running');

    presence([]);
    expect(await browserState()).toBe('stopped');
    expect(events).toContain('computer.state');

    events.length = 0;
    presence([sessionOf(chiefId)]);
    expect(await browserState()).toBe('running');
    expect(events).toContain('computer.state');
  });

  test('a runner that does not report its open browsers leaves them as they are', async () => {
    const { presence, browserState } = setup();
    presence(undefined);
    expect(await browserState()).toBe('running');
  });

  test('a browser the Coordinator is driving stays open while the runner’s list still predates it', async () => {
    const { machineId, chiefId, presence, browserState } = setup();
    const end = beginAgentBrowserActivity({
      db: s.db,
      hub: s.hub,
      teamId: s.team.id,
      scopeKey: `browser:${chiefId}`,
      machineId,
      title: null,
      todoId: null,
      threadId: null,
    });
    presence([]);
    expect(await browserState()).toBe('running');
    end();
  });

  test('using a stopped browser again opens it at once', async () => {
    const { machineId, chiefId, presence, browserState } = setup();
    presence([]);
    expect(await browserState()).toBe('stopped');
    pinAgentBrowserComputer(s.db, s.team.id, chiefId, machineId);
    expect(await browserState()).toBe('running');
  });
});
