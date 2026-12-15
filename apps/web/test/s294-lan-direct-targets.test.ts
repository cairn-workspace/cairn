import { describe, expect, test } from 'vitest';
import { lanDirectCandidateTargets, type OpenedComputerScreen } from '../src/api/computer-screen.js';

function makeOpened(protocol: 'ws' | 'wss', hosts: string[]): OpenedComputerScreen {
  return {
    path: '/api/computer-screen/ch-1',
    wsProtocols: ['binary', 'cairn-cap.abc'],
    kind: 'view',
    expiresAt: Date.now() + 60_000,
    generation: 1,
    lanDirect: {
      protocol,
      hosts,
      port: 49210,
      path: '/cairn-lan-screen/ch-1',
      token: 'a'.repeat(32),
      expiresAt: Date.now() + 60_000,
      generation: 1,
    },
  };
}

describe('s294 lanDirectCandidateTargets protocol matrix', () => {
  test('returns only browser-trusted wss:// DNS targets when pageProtocol is https: and lanDirect.protocol is wss', () => {
    const opened = makeOpened('wss', ['mac-mini.tailac09a9.ts.net', '192.168.1.42', 'macmini.local']);
    const targets = lanDirectCandidateTargets(opened, 'https:');
    expect(targets.map((t) => t.url)).toEqual([
      'wss://mac-mini.tailac09a9.ts.net:49210/cairn-lan-screen/ch-1',
    ]);
  });

  test('returns empty list on https: when only raw IPs or .local hosts exist', () => {
    const opened = makeOpened('wss', ['192.168.1.42', 'macmini.local']);
    expect(lanDirectCandidateTargets(opened, 'https:')).toEqual([]);
  });

  test('skips plain ws:// targets when pageProtocol is https:', () => {
    const opened = makeOpened('ws', ['192.168.1.42']);
    expect(lanDirectCandidateTargets(opened, 'https:')).toEqual([]);
  });

  test('uses wss:// for Tailscale *.ts.net and ws:// for private LAN hosts when pageProtocol is http:', () => {
    const opened = makeOpened('wss', ['mac-mini.tailac09a9.ts.net', '192.168.1.42', 'macmini.local']);
    const targets = lanDirectCandidateTargets(opened, 'http:');
    expect(targets.map((t) => t.url)).toEqual([
      'wss://mac-mini.tailac09a9.ts.net:49210/cairn-lan-screen/ch-1',
      'ws://192.168.1.42:49210/cairn-lan-screen/ch-1',
      'ws://macmini.local:49210/cairn-lan-screen/ch-1',
    ]);
  });
});
