import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const BRIDGE_JS = readFileSync(
  resolve(import.meta.dirname, '../../tauri/src-tauri/src/bridge.js'),
  'utf8',
);

interface BridgeWindow {
  location: URL;
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  __TAURI__: {
    core: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> };
    event: { listen: () => Promise<() => void> };
  };
  addEventListener: () => void;
  cairnDesktop?: {
    host: {
      getDeviceToken: (origin: string, environmentId?: string) => Promise<string | null>;
      saveDeviceToken: (origin: string, token: string, environmentId?: string) => Promise<void>;
      clearDeviceToken: (origin: string, environmentId?: string) => Promise<void>;
    };
  };
}

function bootBridge(
  origin: string,
  handlers: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
  },
): BridgeWindow {
  const win: BridgeWindow = {
    location: new URL(`${origin}/app`),
    fetch: handlers.fetch,
    __TAURI__: {
      core: { invoke: handlers.invoke },
      event: { listen: async () => () => {} },
    },
    addEventListener: () => {},
  };
  const context = vm.createContext({
    window: win,
    URL,
    Headers,
    Request,
    Response,
    console,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(BRIDGE_JS, context);
  return win;
}

describe('s274: Tauri bridge environmentId device token reuse', () => {
  it('resolves environmentId from /api/remote/descriptor and reuses device token across origins on 401', async () => {
    const invoke = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'host_get_device_token' && args.environmentId === 'env-shared-1') {
        return 'cairn_dev_reused_from_tailscale';
      }
      return null;
    });

    let exchanged = false;
    const rawFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'https://34-80-166-223.sslip.io').pathname;
      if (pathname === '/api/remote/descriptor') {
        return Response.json({ environmentId: 'env-shared-1', version: 1 });
      }
      if (pathname === '/api/auth/access') {
        const authHeader = new Headers(init?.headers).get('authorization');
        if (authHeader === 'Bearer cairn_dev_reused_from_tailscale') {
          exchanged = true;
          return Response.json({ ok: true }, { status: 200 });
        }
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (pathname === '/api/projects') {
        return exchanged
          ? Response.json([{ id: 'p1' }], { status: 200 })
          : Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    });

    const win = bootBridge('https://34-80-166-223.sslip.io', { fetch: rawFetch, invoke });
    const res = await win.fetch('/api/projects');
    expect(res.status).toBe(200);
    expect(invoke).toHaveBeenCalledWith('host_get_device_token', {
      origin: 'https://34-80-166-223.sslip.io',
      environmentId: 'env-shared-1',
    });
  });

  it('persists device token with environmentId when GET /api/auth/session succeeds after sign-in', async () => {
    const invoke = vi.fn(async () => null);
    const rawFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'https://34-80-166-223.sslip.io').pathname;
      if (pathname === '/api/auth/session') {
        return Response.json({ authenticated: true }, { status: 200 });
      }
      if (pathname === '/api/auth/device-token') {
        return Response.json(
          {
            token: 'cairn_dev_newly_minted',
            deviceId: 'dev-99',
          },
          { status: 201 },
        );
      }
      if (pathname === '/api/remote/descriptor') {
        return Response.json({ environmentId: 'env-shared-1', version: 1 });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    });

    const win = bootBridge('https://34-80-166-223.sslip.io', { fetch: rawFetch, invoke });
    const res = await win.fetch('/api/auth/session');
    expect(res.status).toBe(200);
    expect(invoke).toHaveBeenCalledWith('host_save_device_token', {
      origin: 'https://34-80-166-223.sslip.io',
      token: 'cairn_dev_newly_minted',
      environmentId: 'env-shared-1',
    });
  });
});
