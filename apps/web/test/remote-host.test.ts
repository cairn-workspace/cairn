import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import {
  addAndSwitchRemoteHost,
  connectRemoteHostWithPairing,
  parseRemoteHostOrigin,
  remoteHostAddressError,
} from '../src/resources/remote-host.js';

describe('parseRemoteHostOrigin', () => {
  it('normalizes origin and derives the default host name from hostname', () => {
    expect(parseRemoteHostOrigin(' https://studio-mac.tail4c2a.ts.net/app/settings ')).toEqual({
      origin: 'https://studio-mac.tail4c2a.ts.net',
      defaultName: 'studio-mac',
    });
    expect(parseRemoteHostOrigin('http://100.64.0.12:8787/')).toEqual({
      origin: 'http://100.64.0.12:8787',
      defaultName: '100.64.0.12',
    });
  });

  it('rejects empty, relative, or non-http URLs', () => {
    expect(parseRemoteHostOrigin('')).toBeNull();
    expect(parseRemoteHostOrigin('studio-mac.tail4c2a.ts.net')).toBeNull();
    expect(parseRemoteHostOrigin('ftp://studio-mac.tail4c2a.ts.net')).toBeNull();
    expect(parseRemoteHostOrigin('javascript:alert(1)')).toBeNull();
  });
});

describe('remoteHostAddressError', () => {
  const t = (key: string) => key;

  it('takes an https host, keeps plain http to this computer, and refuses plain http to another one', () => {
    for (const ok of [
      'https://studio-mac.tail4c2a.ts.net/app',
      'http://localhost:8787',
      'http://app.localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
    ]) {
      expect(remoteHostAddressError(ok, t), ok).toBeNull();
    }
    for (const remote of [
      'http://100.106.216.59:5174/app#pair=x&env=y',
      'http://192.168.1.20:8787',
      'http://studio-mac.tail4c2a.ts.net',
      'http://0.0.0.0:8787',
    ]) {
      expect(remoteHostAddressError(remote, t), remote).toBe('请使用主机的 https:// 地址。');
    }
    expect(remoteHostAddressError('studio-mac', t)).toBe('请输入以 https:// 开头的完整主机地址。');
  });
});

describe('addAndSwitchRemoteHost', () => {
  it('saves with the derived host name when omitted and switches immediately', async () => {
    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        {
          id: 'remote-1234',
          kind: 'remote',
          name: 'studio-mac',
          url: 'https://studio-mac.tail4c2a.ts.net',
        },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const addRemote = vi.fn().mockResolvedValue(remoteStatus);
    const switchHost = vi.fn().mockResolvedValue({ ...remoteStatus, activeId: 'remote-1234' });
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      switch: switchHost,
      setResident: vi.fn(),
    };

    await addAndSwitchRemoteHost(bridge, { url: 'https://studio-mac.tail4c2a.ts.net/app' });
    expect(addRemote).toHaveBeenCalledWith({
      name: 'studio-mac',
      url: 'https://studio-mac.tail4c2a.ts.net',
    });
    expect(switchHost).toHaveBeenCalledWith('remote-1234');
  });

  it('prefers the explicit host name when provided and throws on invalid URLs', async () => {
    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-9', kind: 'remote', name: 'Work Mac', url: 'http://mac-mini.local:8787' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const addRemote = vi.fn().mockResolvedValue(remoteStatus);
    const switchHost = vi.fn().mockResolvedValue(remoteStatus);
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      switch: switchHost,
      setResident: vi.fn(),
    };

    await expect(addAndSwitchRemoteHost(bridge, { url: 'not-a-url' })).rejects.toThrow(
      'Invalid remote host URL',
    );
    await addAndSwitchRemoteHost(bridge, {
      name: '  Work Mac ',
      url: 'http://mac-mini.local:8787',
    });
    expect(addRemote).toHaveBeenCalledWith({
      name: 'Work Mac',
      url: 'http://mac-mini.local:8787',
    });
    expect(switchHost).toHaveBeenCalledWith('remote-9');
  });

  it('extracts pairing fragment and redeems grant before adding host', async () => {
    const parsed = parseRemoteHostOrigin('https://host.example/app#pair=code123&env=env-9');
    expect(parsed).toEqual({
      origin: 'https://host.example',
      defaultName: 'host',
      pairing: { code: 'code123', environmentId: 'env-9' },
    });

    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-7', kind: 'remote', name: 'host', url: 'https://host.example' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote: vi.fn().mockResolvedValue(remoteStatus),
      removeRemote: vi.fn(),
      switch: vi.fn().mockResolvedValue(remoteStatus),
      setResident: vi.fn(),
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ token: 'cairn_dev_abc', deviceId: 'dev-1', environmentId: 'env-9' }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            environmentId: 'env-9',
            routeMode: 'private',
            signalUrl: '/api/remote/signal',
            iceServers: [],
            protocolVersion: 1,
            minProtocolVersion: 1,
            hostOnline: false,
            activePeers: 0,
          }),
          { status: 200 },
        ),
      ) as typeof fetch;

    try {
      const result = await connectRemoteHostWithPairing(bridge, {
        url: 'https://host.example/app#pair=code123&env=env-9',
      });
      expect(result.mode).toBe('http');
      expect(bridge.addRemote).toHaveBeenCalledWith({ name: 'host', url: 'https://host.example' });
      expect(bridge.switch).toHaveBeenCalledWith('remote-7');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
