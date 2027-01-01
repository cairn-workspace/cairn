import { describe, expect, test } from 'vitest';
import { buildRunnerFallbackUrls } from '../src/lib/remote-routes.js';
import {
  lookupSshConfigForHosts,
  parseTailscaleStatusPeers,
} from '../src/machines/tailnet-discovery.js';

const SYNTHETIC_TAILNET_FIXTURE = {
  BackendState: 'Running',
  Self: {
    ID: 'self-laptop',
    HostName: 'owner-laptop',
    DNSName: 'owner-laptop.tail-example.ts.net.',
    OS: 'macOS',
    TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
    Online: true,
  },
  Peer: {
    ingress1: {
      ID: 'ing-1',
      HostName: 'funnel-ingress-node',
      DNSName: '',
      OS: '',
      TailscaleIPs: ['fd7a:115c:a1e0::1'],
      Online: true,
    },
    iphoneOffline: {
      ID: 'ios-1',
      HostName: 'localhost',
      DNSName: 'phone-a.tail-example.ts.net.',
      OS: 'iOS',
      TailscaleIPs: ['100.64.0.41', 'fd7a:115c:a1e0::41'],
      Online: false,
    },
    iphoneOnline: {
      ID: 'ios-2',
      HostName: 'localhost',
      DNSName: 'phone-b.tail-example.ts.net.',
      OS: 'iOS',
      TailscaleIPs: ['100.64.0.42', 'fd7a:115c:a1e0::42'],
      Online: true,
    },
    androidOnline: {
      ID: 'and-1',
      HostName: 'pixel-demo',
      DNSName: 'pixel-demo.tail-example.ts.net.',
      OS: 'android',
      TailscaleIPs: ['100.64.0.43'],
      Online: true,
    },
    sharedNode: {
      ID: 'share-1',
      HostName: 'external-box',
      DNSName: 'external-box.other.ts.net.',
      OS: 'linux',
      TailscaleIPs: ['100.64.0.88'],
      Online: true,
      ShareeNode: true,
    },
    linuxServer: {
      ID: 'node-linux',
      HostName: 'cloud-devbox',
      DNSName: 'cloud-devbox.tail-example.ts.net.',
      OS: 'linux',
      TailscaleIPs: ['fd7a:115c:a1e0::20', '100.64.0.20'],
      Online: true,
      sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISyntheticKey'],
      LastSeen: '2027-01-01T09:00:00Z',
      KeyExpiry: '0001-01-01T00:00:00Z',
    },
    studioMac: {
      ID: 'node-mac',
      HostName: 'studio-mac',
      DNSName: 'studio-mac.tail-example.ts.net.',
      OS: 'macOS',
      TailscaleIPs: ['100.64.0.21', 'fd7a:115c:a1e0::21'],
      Online: true,
      LastSeen: '2027-01-01T09:00:00Z',
    },
    wslBox: {
      ID: 'node-wsl',
      HostName: 'linux-no-ssh',
      DNSName: 'linux-no-ssh.tail-example.ts.net.',
      OS: 'linux',
      TailscaleIPs: ['100.64.0.22'],
      Online: true,
    },
    winDesk: {
      ID: 'node-win',
      HostName: '办公电脑',
      DNSName: 'win-desk.tail-example.ts.net.',
      OS: 'windows',
      TailscaleIPs: ['100.64.0.23'],
      Online: false,
      LastSeen: '2026-12-30T10:00:00Z',
    },
  },
};

describe('tailnet discovery', () => {
  test('filters out ingress nodes, phones, shared nodes, and self while keeping real computers', () => {
    const result = parseTailscaleStatusPeers(JSON.stringify(SYNTHETIC_TAILNET_FIXTURE), {
      tcpPort22Open: new Map([
        ['100.64.0.21', true],
        ['100.64.0.22', false],
      ]),
      now: Date.parse('2027-01-01T09:05:00Z'),
    });
    expect(result.state).toBe('ready');
    expect(result.peers.map((p) => p.name)).toEqual([
      'cloud-devbox',
      'studio-mac',
      'linux-no-ssh',
      '办公电脑',
    ]);
    expect(
      result.peers.map((p) => ({
        name: p.name,
        os: p.os,
        ip: p.tailscaleIPs[0],
        readiness: p.readiness,
        reason: p.reason,
      })),
    ).toEqual([
      {
        name: 'cloud-devbox',
        os: 'linux',
        ip: '100.64.0.20',
        readiness: 'ready',
        reason: 'ready',
      },
      { name: 'studio-mac', os: 'macos', ip: '100.64.0.21', readiness: 'ready', reason: 'ready' },
      {
        name: 'linux-no-ssh',
        os: 'linux',
        ip: '100.64.0.22',
        readiness: 'needs-ssh',
        reason: 'linux-no-ssh',
      },
      {
        name: '办公电脑',
        os: 'windows',
        ip: '100.64.0.23',
        readiness: 'offline',
        reason: 'offline',
      },
    ]);
    expect(result.peers[0]?.keyExpiry).toBeNull();
  });

  test('returns not-connected when BackendState is not Running', () => {
    expect(
      parseTailscaleStatusPeers(JSON.stringify({ BackendState: 'Stopped', Peer: {} })),
    ).toEqual({
      state: 'not-connected',
      peers: [],
    });
    expect(parseTailscaleStatusPeers('not-json')).toEqual({
      state: 'unavailable',
      peers: [],
    });
  });

  test('lookupSshConfigForHosts resolves matching user and port without leaking wildcard Host *', () => {
    const config = `
Host *
  User wrong-wildcard
  Port 9999

Host studio
  HostName 100.64.0.21
  User alice
  Port 22

Host cloud-dev
  HostName 100.64.0.20
  User bob
  Port 2222
`;
    expect(lookupSshConfigForHosts(['100.64.0.21'], config)).toEqual({ user: 'alice', port: 22 });
    expect(
      lookupSshConfigForHosts(['100.64.0.20', 'cloud-devbox.tail-example.ts.net'], config),
    ).toEqual({
      user: 'bob',
      port: 2222,
    });
    expect(lookupSshConfigForHosts(['100.64.0.22'], config)).toBeNull();
  });

  test('buildRunnerFallbackUrls prefers tailnet over lan and excludes primary and loopback', () => {
    expect(
      buildRunnerFallbackUrls('http://100.64.0.10:8787/', [
        { kind: 'lan', url: 'http://192.0.2.10:8787' },
        { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        { kind: 'tailnet', url: 'https://laptop.tail-example.ts.net' },
        { kind: 'lan', url: 'http://127.0.0.1:8787' },
        { kind: 'lan', url: 'http://192.0.2.10:8787' },
      ]),
    ).toEqual(['https://laptop.tail-example.ts.net', 'http://192.0.2.10:8787']);
  });
});
