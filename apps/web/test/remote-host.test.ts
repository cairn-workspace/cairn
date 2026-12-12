import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import {
  addRemoteHost,
  pairRemoteHost,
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

describe('addRemoteHost', () => {
  it('saves with the derived host name when omitted and returns the saved host for 更换 to switch to', async () => {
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
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      setResident: vi.fn(),
      pairRemote: vi.fn(),
    };

    await expect(
      addRemoteHost(bridge, { url: 'https://studio-mac.tail4c2a.ts.net/app' }),
    ).resolves.toBe('remote-1234');
    expect(addRemote).toHaveBeenCalledWith({
      name: 'studio-mac',
      url: 'https://studio-mac.tail4c2a.ts.net',
    });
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
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      setResident: vi.fn(),
      pairRemote: vi.fn(),
    };

    await expect(addRemoteHost(bridge, { url: 'not-a-url' })).rejects.toThrow(
      'Invalid remote host URL',
    );
    await expect(
      addRemoteHost(bridge, { name: '  Work Mac ', url: 'http://mac-mini.local:8787' }),
    ).resolves.toBe('remote-9');
    expect(addRemote).toHaveBeenCalledWith({
      name: 'Work Mac',
      url: 'http://mac-mini.local:8787',
    });
  });

  it('extracts the pairing fragment and redeems its code through the desktop shell', async () => {
    const parsed = parseRemoteHostOrigin('https://host.example/app#pair=code123&env=env-9');
    expect(parsed).toEqual({
      origin: 'https://host.example',
      defaultName: 'host',
      pairing: { code: 'code123', environmentId: 'env-9' },
    });
    const pairRemote = vi.fn().mockResolvedValue('cairn_dev_abc');
    const bridge = {
      status: vi.fn(),
      addRemote: vi.fn(),
      removeRemote: vi.fn(),
      setResident: vi.fn(),
      pairRemote,
    } satisfies DesktopHostBridge;
    if (parsed?.pairing == null) throw new Error('no pairing');

    await expect(pairRemoteHost(bridge, { ...parsed, pairing: parsed.pairing }, 'host')).resolves.toBe(
      'cairn_dev_abc',
    );
    expect(pairRemote).toHaveBeenCalledWith({
      origin: 'https://host.example',
      code: 'code123',
      environmentId: 'env-9',
      name: 'host',
    });
  });
});
