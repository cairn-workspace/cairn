import { describe, expect, it } from 'vitest';
import {
  addRemote,
  deviceTokenFor,
  emptyHostFile,
  finishSwitch,
  LOCAL_ID,
  parseHostFile,
  removeRemote,
  resolveTarget,
  serializeHostFile,
  switchTo,
  validateRemoteUrl,
} from '../src/core/hosts.js';

const TAURI_HOST_FILE = JSON.stringify({
  hosts: {
    activeId: 'remote-cairn-example-com',
    remotes: [
      { id: 'remote-cairn-example-com', name: 'Prod', url: 'https://cairn.example.com/' },
      { id: 'dup', name: 'Dup', url: 'https://cairn.example.com' },
      { id: 'plain', name: 'Plain', url: 'http://10.0.0.5:8787' },
    ],
    deviceTokens: { 'https://cairn.example.com': 'cairn_dev_abc' },
    envDeviceTokens: { env1: 'cairn_dev_env' },
  },
  switch: { fromId: 'local', toId: 'remote-cairn-example-com', step: 'save', startedAtMs: 5 },
});

describe('host file shared with the Tauri shell', () => {
  it('reads what the Tauri shell wrote and drops entries the Tauri shell would refuse', () => {
    const file = parseHostFile(TAURI_HOST_FILE);
    expect(file.hosts.remotes.map((r) => r.id)).toEqual(['remote-cairn-example-com']);
    expect(file.hosts.activeId).toBe('remote-cairn-example-com');
    expect(file.switch?.toId).toBe('remote-cairn-example-com');
    expect(resolveTarget(file.hosts)).toEqual({
      kind: 'remote',
      id: 'remote-cairn-example-com',
      url: 'https://cairn.example.com',
    });
  });

  it('falls back to the local host when the active id is unknown or the file is garbage', () => {
    expect(parseHostFile('{nope').hosts.activeId).toBe(LOCAL_ID);
    expect(
      parseHostFile(JSON.stringify({ hosts: { activeId: 'ghost', remotes: [] } })).hosts.activeId,
    ).toBe(LOCAL_ID);
    expect(parseHostFile(null)).toEqual(emptyHostFile());
  });

  it('round-trips through serialize so the Tauri shell can read it back', () => {
    const file = parseHostFile(TAURI_HOST_FILE);
    expect(parseHostFile(serializeHostFile(file))).toEqual(file);
  });
});

describe('host addresses', () => {
  it.each([
    ['', 'empty'],
    ['not a url', 'invalid'],
    ['ftp://x.example.com', 'invalid'],
    ['https://user:pw@x.example.com', 'credentials'],
    ['http://x.example.com', 'insecure'],
  ])('refuses %s as %s', (raw, refusal) => {
    expect(validateRemoteUrl(raw)).toEqual({ ok: false, refusal });
  });

  it('accepts https and loopback http', () => {
    expect(validateRemoteUrl('https://a.example.com').ok).toBe(true);
    expect(validateRemoteUrl('http://127.0.0.1:8787').ok).toBe(true);
  });

  it('adds a host once per origin and removes its device token with it', () => {
    const file = parseHostFile(TAURI_HOST_FILE);
    const again = addRemote(file.hosts, 'Again', 'https://cairn.example.com/x');
    expect(typeof again === 'string' ? again : again.hosts.remotes.length).toBe(1);
    const removed = removeRemote(file.hosts, 'remote-cairn-example-com');
    expect(removed.activeId).toBe(LOCAL_ID);
    expect(removed.deviceTokens).toBeUndefined();
  });

  it('finds the device token by environment first, then by origin', () => {
    const file = parseHostFile(TAURI_HOST_FILE);
    expect(deviceTokenFor(file.hosts, 'https://cairn.example.com', 'env1')).toBe('cairn_dev_env');
    expect(deviceTokenFor(file.hosts, 'https://cairn.example.com')).toBe('cairn_dev_abc');
  });
});

describe('host switch journal', () => {
  it('records the switch and clears it when finished', () => {
    const file = parseHostFile(serializeHostFile({ hosts: parseHostFile(TAURI_HOST_FILE).hosts }));
    const switched = switchTo(file, LOCAL_ID, 42);
    expect(switched.hosts.activeId).toBe(LOCAL_ID);
    expect(switched.switch).toEqual({
      fromId: 'remote-cairn-example-com',
      toId: LOCAL_ID,
      step: 'save',
      startedAtMs: 42,
    });
    expect(finishSwitch(switched).switch).toBeUndefined();
    expect(switchTo(file, 'ghost', 1)).toBe(file);
  });
});
