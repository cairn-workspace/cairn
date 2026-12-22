import { describe, expect, test } from 'vitest';
import {
  abandonHostFile,
  addRemoteHost,
  advanceHostFile,
  bootSteps,
  completeHostFile,
  createDefaultPersistedHosts,
  LOCAL_HOST_ID,
  normalizeRemoteOrigin,
  redactDeviceTokens,
  removeRemoteHost,
  resolveBootTarget,
  resumeHostFile,
  slugForRemote,
  switchSteps,
  validateDeviceToken,
  validateRemoteHostInput,
  validateRemoteUrl,
} from '../src/client-host/host-switch-schema.js';

describe('host-switch-schema', () => {
  test('validates remote URLs and rejects invalid schemes or empty labels', () => {
    expect(validateRemoteUrl('http://127.0.0.1:8787').ok).toBe(true);
    expect(validateRemoteUrl('https://host.example.com:8443/path')).toMatchObject({
      ok: true,
      origin: 'https://host.example.com:8443',
    });
    expect(validateRemoteUrl('http://remote.example.com')).toEqual({
      ok: false,
      reason: 'not_https',
    });
    expect(validateRemoteUrl('ftp://remote.example.com')).toEqual({
      ok: false,
      reason: 'not_an_address',
    });
    expect(validateRemoteHostInput({ url: 'https://a.example.com', label: '   ' })).toEqual({
      ok: false,
      reason: 'empty_label',
    });
    expect(normalizeRemoteOrigin('https://b.example.com/team')).toEqual({
      ok: true,
      origin: 'https://b.example.com',
    });
  });

  test('manages host registry, slugs, boot targets, and step plans', () => {
    const initial = createDefaultPersistedHosts();
    const added = addRemoteHost(initial, { url: 'https://node.example.com', label: 'Office' });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(slugForRemote('https://node.example.com', added.hosts.remotes)).toBe(
      'remote-node-example-com-2',
    );
    expect(switchSteps(true)).toEqual(['save', 'stop', 'start', 'open']);
    expect(switchSteps(false)).toEqual(['probe', 'save', 'stop', 'open']);
    expect(bootSteps(false)).toEqual(['probe', 'open']);

    const remoteActive = { ...added.hosts, activeId: added.host.id };
    expect(resolveBootTarget(remoteActive)).toMatchObject({
      kind: 'remote',
      id: added.host.id,
      origin: 'https://node.example.com',
    });

    const removed = removeRemoteHost(remoteActive, added.host.id);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.hosts.activeId).toBe(LOCAL_HOST_ID);
    expect(resolveBootTarget(removed.hosts)).toEqual({ kind: 'local' });
  });

  test('tracks journal transitions and redacts device tokens', () => {
    const initial = createDefaultPersistedHosts();
    const added = addRemoteHost(initial, { url: 'https://node.example.com', label: 'Office' });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const base = { hosts: added.hosts };
    const probing = advanceHostFile(base, {
      fromId: LOCAL_HOST_ID,
      toId: added.host.id,
      step: 'probe',
      startedAtMs: 1000,
    });
    expect(probing.switch?.step).toBe('probe');
    expect(probing.hosts.activeId).toBe(LOCAL_HOST_ID);
    expect(resumeHostFile(probing).hosts.activeId).toBe(added.host.id);

    const abandoned = abandonHostFile(probing, LOCAL_HOST_ID);
    expect(abandoned.rolledBack).toBe(true);
    expect(abandoned.file.hosts.activeId).toBe(LOCAL_HOST_ID);
    expect(abandoned.file.switch).toBeUndefined();
    expect(completeHostFile(probing).switch).toBeUndefined();

    expect(validateDeviceToken('cairn_dev_abc123')).toEqual({
      ok: true,
      token: 'cairn_dev_abc123',
    });
    expect(validateDeviceToken('invalid').ok).toBe(false);
    expect(redactDeviceTokens('Bearer cairn_dev_secret999 leaked')).toBe(
      'Bearer cairn_dev_[REDACTED] leaked',
    );
  });
});
