import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  activeConnectionOf,
  addRemoteConnection,
  changeRemoteConnectionUrl,
  InsecureRemoteUrlError,
  isInsecureRemote,
  readConnectionCatalog,
  runnerHomeForConnection,
  setActiveConnection,
} from '../src/connections.js';
import { offlinePageHtml } from '../src/offline-page.js';
import { startLocalRunner } from '../src/runner.js';

const OLD = 'https://10.0.0.5:8787';
const NEW = 'https://cairn.example.com';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = makeTestTempDir('cairn-server-moved-');
  dirs.push(dir);
  return dir;
}

interface PageHost {
  changeAddress: (url: string) => Promise<unknown>;
  switch: (id: string) => Promise<unknown>;
  retry: () => Promise<boolean>;
}

interface FakeElement {
  hidden: boolean;
  disabled: boolean;
  textContent: string;
  value: string;
  fire: (type: string) => void;
}

function openOfflinePage(
  host: PageHost,
  saved: { hostUrl?: string; insecure?: boolean } = {},
): { html: string; byId: (id: string) => FakeElement } {
  const html = offlinePageHtml({
    locale: 'zh',
    hostName: '10.0.0.5:8787',
    hostUrl: OLD,
    remote: true,
    ...saved,
  });
  const elements = new Map<string, FakeElement>();
  const byId = (id: string): FakeElement => {
    const tag = new RegExp(`<(\\w+)[^>]*\\bid="${id}"([^>]*)>([^<]*)`).exec(html);
    if (tag === null) throw new Error(`no element #${id} on the page`);
    let element = elements.get(id);
    if (element === undefined) {
      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const created: FakeElement & Record<string, unknown> = {
        hidden: /\shidden[\s>]/.test(`${tag[0]}>`),
        disabled: false,
        textContent: tag[3] ?? '',
        value: /value="([^"]*)"/.exec(tag[0])?.[1] ?? '',
        addEventListener: (type: string, listener: (event: unknown) => void) => {
          listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        },
        focus: () => undefined,
        select: () => undefined,
        fire: (type: string) => {
          for (const listener of listeners.get(type) ?? [])
            listener({ preventDefault: () => undefined });
        },
      };
      element = created;
      elements.set(id, element);
    }
    return element;
  };
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
  runInNewContext(script, {
    window: { cairnDesktop: { host } },
    document: { getElementById: (id: string) => (html.includes(`id="${id}"`) ? byId(id) : null) },
  });
  return { html, byId };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the unreachable-server screen', () => {
  test('changes the active connection address from the page', async () => {
    const asked: string[] = [];
    const page = openOfflinePage({
      changeAddress: async (url) => {
        asked.push(url);
        return asked.length === 1 ? { ok: false, reason: 'no-answer' } : { ok: true };
      },
      switch: async () => null,
      retry: async () => false,
    });
    expect(page.byId('change-btn').textContent).toBe('更换服务器地址');
    expect(page.byId('local-btn').textContent).toBe('改用本机');
    expect(page.byId('address-form').hidden).toBe(true);

    page.byId('change-btn').fire('click');
    expect(page.byId('address-form').hidden).toBe(false);
    expect(page.byId('actions').hidden).toBe(true);
    page.byId('address-input').value = NEW;
    page.byId('address-form').fire('submit');
    await settle();
    expect(asked).toEqual([NEW]);
    expect(page.byId('address-error').textContent).toBe('无法连接这个地址，请检查后重试。');
    expect(page.byId('address-save').disabled).toBe(false);

    page.byId('address-form').fire('submit');
    await settle();
    expect(asked).toEqual([NEW, NEW]);
    expect(page.byId('address-save').disabled).toBe(true);
  });

  test('says to use the https address when the new one is plain http to another computer', async () => {
    const page = openOfflinePage({
      changeAddress: async () => ({ ok: false, reason: 'insecure' }),
      switch: async () => null,
      retry: async () => false,
    });
    page.byId('change-btn').fire('click');
    page.byId('address-input').value = 'http://10.0.0.6:8787';
    page.byId('address-form').fire('submit');
    await settle();
    expect(page.byId('address-error').textContent).toBe('请使用主机的 https:// 地址。');
  });

  test('switches to this computer from the page', async () => {
    const switched: string[] = [];
    const page = openOfflinePage({
      changeAddress: async () => ({ ok: true }),
      switch: async (id) => {
        switched.push(id);
        return {};
      },
      retry: async () => false,
    });
    page.byId('local-btn').fire('click');
    await settle();
    expect(switched).toEqual(['local']);
  });

  test('a host saved at plain http opens here: use its https address, or this computer', async () => {
    const userData = tempDir();
    writeFileSync(
      join(userData, 'connections.json'),
      JSON.stringify({
        activeId: 'remote-old',
        items: [{ id: 'remote-old', name: '10.0.0.5:8787', url: 'http://10.0.0.5:8787' }],
      }),
    );
    const asked: string[] = [];
    const switched: string[] = [];
    const page = openOfflinePage(
      {
        changeAddress: async (url) => {
          asked.push(url);
          return { ok: true };
        },
        switch: async (id) => {
          switched.push(id);
          return {};
        },
        retry: async () => false,
      },
      { hostUrl: 'http://10.0.0.5:8787', insecure: true },
    );
    const shown = page.html.slice(0, page.html.indexOf('<script>'));
    expect(shown).toContain('请使用主机的 https:// 地址。');
    expect(shown).not.toContain('恢复连接后页面自动打开');
    expect(shown).not.toContain('id="retry-btn"');
    expect(isInsecureRemote(activeConnectionOf(readConnectionCatalog(userData)))).toBe(true);
    expect(isInsecureRemote({ kind: 'remote', id: 'r', name: 'r', url: NEW })).toBe(false);
    expect(isInsecureRemote({ kind: 'local', id: 'local' })).toBe(false);

    page.byId('local-btn').fire('click');
    await settle();
    expect(switched).toEqual(['local']);

    page.byId('change-btn').fire('click');
    expect(page.byId('address-input').value).toBe('http://10.0.0.5:8787');
    page.byId('address-input').value = NEW;
    page.byId('address-form').fire('submit');
    await settle();
    expect(asked).toEqual([NEW]);
  });

  test('a local host offline page offers no address change', () => {
    const html = offlinePageHtml({
      locale: 'zh',
      hostName: '127.0.0.1:8787',
      hostUrl: 'http://127.0.0.1:8787',
      remote: false,
    });
    expect(html).not.toContain('offline-change-address');
    expect(html).not.toContain('offline-use-local');
  });
});

describe('changing a connection address', () => {
  test('keeps the connection id, so the runner home and its identity stay', () => {
    const userData = tempDir();
    const { added } = addRemoteConnection(userData, { name: '10.0.0.5:8787', url: OLD });
    setActiveConnection(userData, added.id);
    const homeBefore = runnerHomeForConnection('/base', userData, added.id);

    const next = changeRemoteConnectionUrl(userData, added.id, `${NEW}/app`);

    expect(next.activeId).toBe(added.id);
    expect(next.items).toEqual([{ id: added.id, name: 'cairn.example.com', url: NEW }]);
    expect(readConnectionCatalog(userData)).toEqual(next);
    expect(runnerHomeForConnection('/base', userData, next.activeId)).toBe(homeBefore);
  });

  test('drops another entry that already used the new address instead of duplicating it', () => {
    const userData = tempDir();
    const { added: moved } = addRemoteConnection(userData, { name: 'Office', url: OLD });
    addRemoteConnection(userData, { name: 'Stale', url: NEW });
    setActiveConnection(userData, moved.id);

    const next = changeRemoteConnectionUrl(userData, moved.id, NEW);

    expect(next.items).toEqual([{ id: moved.id, name: 'Office', url: NEW }]);
  });

  test('refuses an address that is not https, or plain http to another computer', () => {
    const userData = tempDir();
    const { added } = addRemoteConnection(userData, { name: 'Office', url: OLD });
    expect(() => changeRemoteConnectionUrl(userData, added.id, 'ftp://x')).toThrow();
    expect(() => changeRemoteConnectionUrl(userData, added.id, 'http://10.0.0.6:8787')).toThrow(
      InsecureRemoteUrlError,
    );
    expect(readConnectionCatalog(userData).items[0]?.url).toBe(OLD);
  });
});

function storeMachine(home: string, token: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({ machineId: 'machine-1', token, teamId: 'team-1', serverUrl: OLD })}\n`,
    { mode: 0o600 },
  );
}

function runnerOptions(home: string, fetchImpl: typeof fetch) {
  return {
    root: join(home, 'runner-dist'),
    home,
    origin: NEW,
    ownerToken: '',
    ownerChannelKey: '',
    authMode: 'session' as const,
    fetchImpl,
    otelFile: null,
    serveHomes: [] as string[],
    isQuitting: () => true,
  };
}

describe('the runner after its server moved', () => {
  test('reuses its machine at the new address instead of enrolling a second row', async () => {
    const home = join(tempDir(), 'runner');
    const token = 'a'.repeat(64);
    storeMachine(home, token);
    const paths: string[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      paths.push(`${url.origin}${url.pathname}`);
      const bearer = new Headers(init?.headers).get('authorization');
      if (url.pathname === '/api/machine/me' && bearer === `Bearer ${token}`) {
        return Response.json({ id: 'machine-1', online: false });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    await startLocalRunner(runnerOptions(home, fetchImpl));

    expect(paths.some((path) => path.includes('/api/machine/enroll'))).toBe(false);
    const stored = JSON.parse(readFileSync(join(home, 'machine.json'), 'utf8'));
    expect(stored).toMatchObject({ machineId: 'machine-1', token, serverUrl: NEW });
  });

  test('retires its old machine when the new address does not know the token', async () => {
    const home = join(tempDir(), 'runner');
    const token = 'b'.repeat(64);
    storeMachine(home, token);
    let confirmBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/machine/me') return new Response('unauthorized', { status: 401 });
      if (path === '/api/machine/enroll/start') {
        return Response.json({ enrollId: 'e1', url: `${NEW}/app/machines/authorize?enroll=e1` });
      }
      if (path === '/api/machine/enroll/confirm') {
        confirmBody = JSON.parse(String(init?.body));
        return Response.json({
          machine: {
            machineId: 'machine-1',
            token: 'c'.repeat(64),
            teamId: 'team-1',
            serverUrl: NEW,
          },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    await startLocalRunner(runnerOptions(home, fetchImpl));

    expect(confirmBody).toMatchObject({ enrollId: 'e1', retireToken: token });
  });
});
