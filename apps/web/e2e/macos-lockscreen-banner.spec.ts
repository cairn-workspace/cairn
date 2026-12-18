import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { type WebSocket, WebSocketServer } from 'ws';
import { mockLive, THREAD } from './chief-home-mock.js';

const FB = { width: 64, height: 40 };

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

const PIXEL_FORMAT = [32, 24, 0, 1, ...u16(255), ...u16(255), ...u16(255), 0, 8, 16, 0, 0, 0];

function serverInit(): Buffer {
  const name = Buffer.from('mac-mini');
  return Buffer.from([
    ...u16(FB.width),
    ...u16(FB.height),
    ...PIXEL_FORMAT,
    ...u32(name.length),
    ...name,
  ]);
}

function solidFrame(): Buffer {
  const pixels = Buffer.alloc(FB.width * FB.height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 0x1e;
    pixels[i + 1] = 0x29;
    pixels[i + 2] = 0x3b;
  }
  const head = [
    0,
    0,
    ...u16(1),
    ...u16(0),
    ...u16(0),
    ...u16(FB.width),
    ...u16(FB.height),
    ...u32(0),
  ];
  return Buffer.concat([Buffer.from(head), pixels]);
}

function clientMessageLength(buf: Buffer): number | null {
  const type = buf[0];
  const known: Record<number, number> = { 0: 20, 3: 10, 4: 8, 5: 6 };
  if (type === undefined) return null;
  if (known[type] !== undefined) return buf.length >= known[type] ? known[type] : null;
  if (type === 2) return buf.length >= 4 ? 4 + 4 * buf.readUInt16BE(2) : null;
  if (type === 6) return buf.length >= 8 ? 8 + buf.readUInt32BE(4) : null;
  return buf.length;
}

function playRfb(ws: WebSocket) {
  let stage: 'version' | 'security' | 'init' | 'normal' = 'version';
  let pending = Buffer.alloc(0);
  let framed = false;
  ws.on('message', (message: Buffer) => {
    pending = Buffer.concat([pending, message]);
    for (;;) {
      if (stage === 'version') {
        if (pending.length < 12) return;
        pending = pending.subarray(12);
        stage = 'security';
        ws.send(Buffer.from([1, 1]));
      } else if (stage === 'security') {
        if (pending.length < 1) return;
        pending = pending.subarray(1);
        stage = 'init';
        ws.send(Buffer.from(u32(0)));
      } else if (stage === 'init') {
        if (pending.length < 1) return;
        pending = pending.subarray(1);
        stage = 'normal';
        ws.send(serverInit());
      } else {
        const length = clientMessageLength(pending);
        if (length === null) return;
        const msg = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (msg[0] === 3 && !framed) {
          framed = true;
          ws.send(solidFrame());
        }
      }
    }
  });
  ws.send(Buffer.from('RFB 003.008\n', 'ascii'));
}

test('shows actionable lockscreen and FileVault banners when remote Mac reports screenLocked', async ({
  page,
}) => {
  const desktopState: {
    ready: true;
    screenLocked: boolean;
    loginWindow: boolean;
    autoUnlockConfigured: boolean;
  } = {
    ready: true,
    screenLocked: true,
    loginWindow: false,
    autoUnlockConfigured: false,
  };

  const relay = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  relay.on('connection', (ws) => playRfb(ws));
  await new Promise<void>((resolve) => relay.once('listening', () => resolve()));
  page.once('close', () => relay.close());
  const screenUrl = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/desktop-stream`;

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        {
          id: 'm-mac',
          kind: 'remote',
          name: 'mac-mini',
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            osPlatform: 'darwin',
            desktop: desktopState,
          },
        },
      ],
    },
    (path, route, json) => {
      if (path === '/api/teams/t1/machines' && route.request().method() === 'GET') {
        return json([
          {
            id: 'm-mac',
            kind: 'remote',
            name: 'mac-mini',
            online: true,
            capabilities: {
              mcpServers: [],
              skills: [],
              osPlatform: 'darwin',
              desktop: { ...desktopState },
            },
          },
        ]);
      }
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({
          computers: [
            {
              id: 'comp-mac',
              kind: 'desktop',
              scopeKey: 'desktop:m-mac',
              state: 'running',
              controlHolder: 'none',
              handoffReason: null,
              machine: { id: 'm-mac', name: 'mac-mini', online: true },
              activity: null,
            },
          ],
        });
      }
      if (path === '/api/teams/t1/computers/comp-mac/screen' && route.request().method() === 'POST') {
        return json({
          path: screenUrl,
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      }
      return undefined;
    },
  );

  await page.goto('/app?pane=machines');
  const banner = page.getByTestId('desktop-live-lock-banner');
  await expect(banner).toBeVisible();
  await expect(page.getByTestId('desktop-live-lock-title')).toContainText(
    '检测到远端 Mac 处于锁屏状态',
  );
  await expect(page.getByTestId('desktop-live-lock-detail')).toContainText('设置 → 密钥与环境变量');
  await expect(page.getByTestId('desktop-live-lock-detail')).toContainText('锁屏自动解锁');
  await expect(page.getByTestId('desktop-lock-banner-reconnect')).toBeVisible();
  await expect(page.getByTestId('desktop-lock-banner-settings')).toHaveAttribute(
    'href',
    '/app/settings/secrets',
  );

  desktopState.loginWindow = true;
  await page.reload();
  await expect(page.getByTestId('desktop-live-lock-detail')).toContainText('冷启动 FileVault');

  desktopState.screenLocked = false;
  desktopState.loginWindow = false;
  await page.reload();
  await expect(page.getByTestId('desktop-live')).toHaveAttribute('data-status', 'live');
  await expect(page.getByTestId('desktop-live-lock-banner')).toHaveCount(0);
});

test('local macOS Keychain auto-unlock UI saves and clears locally with zero server requests containing secrets', async ({
  page,
}) => {
  const capturedApiBodies: string[] = [];

  await page.addInitScript(() => {
    let enabled = false;
    let savedUser: string | null = null;
    const status = () => ({
      supported: true,
      enabled,
      username: savedUser,
      defaultUsername: 'ian',
    });
    const w = window as Window & {
      cairnDesktop?: Record<string, unknown>;
      __lastSavedUnlock?: { username?: string; password: string } | null;
      __unlockClearedCount?: number;
    };
    w.__unlockClearedCount = 0;
    w.cairnDesktop = {
      ...(w.cairnDesktop ?? {}),
      host: {
        status: async () => ({
          activeId: 'local',
          connections: [{ id: 'local', kind: 'local', name: '本机', url: null }],
          residentSupported: false,
          residentInstalled: false,
          attachedToResident: false,
        }),
        addRemote: async () => null,
        removeRemote: async () => null,
        pairRemote: async () => '',
        setResident: async () => null,
      },
      macosUnlock: {
        status: async () => status(),
        save: async (input: { username?: string; password: string }) => {
          w.__lastSavedUnlock = input;
          enabled = true;
          savedUser = input.username?.trim() || 'ian';
          return status();
        },
        clear: async () => {
          w.__unlockClearedCount = (w.__unlockClearedCount ?? 0) + 1;
          enabled = false;
          savedUser = null;
          return status();
        },
      },
    };
  });

  await mockLive(page, {
    threads: [THREAD],
    messages: [],
    machines: [{ id: 'm-mac', kind: 'remote', name: 'mac-mini', online: true }],
  });

  page.on('request', (req) => {
    if (req.url().includes('/api/')) {
      capturedApiBodies.push(`${req.method()} ${req.url()} ${req.postData() ?? ''}`);
    }
  });

  await page.goto('/app/settings/secrets');
  await expect(page.getByTestId('desktop-macos-unlock-row')).toContainText('锁屏自动解锁');
  await expect(page.getByTestId('local-keychain-scope-badge')).toContainText(
    '仅存当前 Mac · 不上传服务端',
  );

  await page.getByTestId('desktop-macos-unlock-switch').click();
  await expect(page.getByTestId('desktop-macos-unlock-form')).toBeVisible();
  await page.getByTestId('desktop-macos-unlock-username').fill('synthetic-user');
  const syntheticPw = 's297-Synthetic#E2E!99';
  await page.getByTestId('desktop-macos-unlock-password').fill(syntheticPw);
  await page.getByTestId('desktop-macos-unlock-save').click();

  await expect(page.getByTestId('desktop-macos-unlock-form')).toHaveCount(0);
  await expect(page.getByTestId('desktop-macos-unlock-row')).toContainText(
    '已为账号 synthetic-user 开启',
  );

  const savedCall = await page.evaluate(
    () =>
      (window as Window & { __lastSavedUnlock?: { username?: string; password: string } })
        .__lastSavedUnlock,
  );
  expect(savedCall).toEqual({ username: 'synthetic-user', password: syntheticPw });

  await page.getByTestId('desktop-macos-unlock-switch').click();
  await expect(page.getByTestId('desktop-macos-unlock-row')).toContainText('未开启');

  for (const payload of capturedApiBodies) {
    expect(payload).not.toContain(syntheticPw);
    expect(payload).not.toContain('synthetic-user');
  }
});
