import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  addRemoteHost,
  bootSteps,
  createDefaultPersistedHosts,
  hostFileSchema,
  LOCAL_HOST_ID,
  redactDeviceTokens,
  removeRemoteHost,
  resolveBootTarget,
  sanitizePersistedHosts,
  statusFromPersistedHosts,
  switchSteps,
  validateDeviceToken,
  validateRemoteHostInput,
  validateRemoteUrl,
} from '../src/client-host/host-switch-schema.js';
import {
  createAtomicFileTokenStore,
  createDefaultDeviceTokenStore,
  createHostSwitchController,
  createMacOsKeychainTokenStore,
  type HostSwitchProgressEvent,
  type KeychainCommandRunner,
  loadHostFile,
  saveHostFileAtomic,
} from '../src/node/client-host/host-switch.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-host-switch-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('host-switch pure schemas and validation', () => {
  test('validates remote URLs and rejects invalid schemes, non-loopback http, and empty labels', () => {
    expect(validateRemoteUrl('https://cairn.example.com:8443/app#pair=abc')).toMatchObject({
      ok: true,
      origin: 'https://cairn.example.com:8443',
    });
    for (const loopback of [
      'http://localhost:8787',
      'http://app.localhost:8787',
      'http://127.0.0.1:8787/',
      'http://127.9.9.9:8787',
      'http://[::1]:8787',
    ]) {
      expect(validateRemoteUrl(loopback).ok).toBe(true);
    }
    for (const nonHttps of [
      'http://100.64.0.10:5174/',
      'http://192.168.1.20:8787',
      'http://studio-mac.tail4c2a.ts.net',
      'http://0.0.0.0:8787',
      'http://localhost.example.com',
    ]) {
      expect(validateRemoteUrl(nonHttps)).toEqual({ ok: false, reason: 'not_https' });
    }
    for (const bad of [
      'ftp://example.com',
      'javascript:alert(1)',
      '   ',
      'not a url',
      'https://',
    ]) {
      expect(validateRemoteUrl(bad)).toEqual({ ok: false, reason: 'not_an_address' });
    }

    expect(validateRemoteHostInput({ url: 'https://box.example.com', label: '   ' })).toEqual({
      ok: false,
      reason: 'empty_label',
    });
    expect(validateRemoteHostInput({ url: 'https://box.example.com', label: '' })).toEqual({
      ok: false,
      reason: 'empty_label',
    });
    expect(
      validateRemoteHostInput({ url: 'https://box.example.com/path', label: 'Studio Mac' }),
    ).toEqual({
      ok: true,
      origin: 'https://box.example.com',
      label: 'Studio Mac',
    });
    expect(validateRemoteHostInput({ url: 'https://box.example.com/path' })).toEqual({
      ok: true,
      origin: 'https://box.example.com',
      label: 'https://box.example.com',
    });
  });

  test('adds, deduplicates, sanitizes, and removes remote hosts cleanly', () => {
    const initial = createDefaultPersistedHosts();
    const added1 = addRemoteHost(initial, {
      url: 'https://box-a.example.com:8443/x',
      label: 'Box A',
    });
    expect(added1.ok).toBe(true);
    if (!added1.ok) return;
    expect(added1.host.url).toBe('https://box-a.example.com:8443');
    expect(added1.host.name).toBe('Box A');

    const updatedSameOrigin = addRemoteHost(added1.hosts, {
      url: 'https://box-a.example.com:8443/other',
      label: 'Box A Renamed',
    });
    expect(updatedSameOrigin.ok).toBe(true);
    if (!updatedSameOrigin.ok) return;
    expect(updatedSameOrigin.hosts.remotes).toHaveLength(1);
    expect(updatedSameOrigin.host.id).toBe(added1.host.id);
    expect(updatedSameOrigin.host.name).toBe('Box A Renamed');

    const activeOnRemote = { ...updatedSameOrigin.hosts, activeId: added1.host.id };
    expect(resolveBootTarget(activeOnRemote)).toEqual({
      kind: 'remote',
      id: added1.host.id,
      url: 'https://box-a.example.com:8443',
      origin: 'https://box-a.example.com:8443',
    });

    expect(removeRemoteHost(activeOnRemote, LOCAL_HOST_ID).ok).toBe(false);

    const removed = removeRemoteHost(activeOnRemote, added1.host.id);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.wasActive).toBe(true);
    expect(removed.hosts.activeId).toBe(LOCAL_HOST_ID);
    expect(removed.hosts.remotes).toHaveLength(0);

    const status = statusFromPersistedHosts(removed.hosts);
    expect(status.activeId).toBe(LOCAL_HOST_ID);
    expect(status.connections).toHaveLength(1);
    expect(status.connections[0]?.kind).toBe('local');
  });

  test('computes switch/boot step plans and sanitizes invalid activeId', () => {
    expect(switchSteps(false)).toEqual(['probe', 'save', 'stop', 'open']);
    expect(switchSteps(true)).toEqual(['save', 'stop', 'start', 'open']);
    expect(bootSteps(false)).toEqual(['probe', 'open']);
    expect(bootSteps(true)).toEqual(['start', 'open']);

    const sanitized = sanitizePersistedHosts({
      activeId: 'missing-id',
      remotes: [],
      deviceTokens: {},
      envDeviceTokens: {},
    });
    expect(sanitized.changed).toBe(true);
    expect(sanitized.hosts.activeId).toBe(LOCAL_HOST_ID);
  });

  test('validates and redacts device tokens without leaking raw secrets', () => {
    const secret = 'cairn_dev_superSecretToken_987654321';
    expect(validateDeviceToken(`  ${secret}  `)).toEqual({ ok: true, token: secret });
    const bad = validateDeviceToken('not-a-valid-secret-value');
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).not.toContain('not-a-valid-secret-value');
    }

    const leaked = `auth failed for Bearer ${secret} and backup cairn_dev_xyz-123.45`;
    const redacted = redactDeviceTokens(leaked);
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain('cairn_dev_xyz-123.45');
    expect(redacted).toContain('cairn_dev_[REDACTED]');
  });
});

describe('device token stores (atomic 0600 file + injectable macOS Keychain adapter)', () => {
  test('atomic file store persists with mode 0600, resolves by environmentId and origin, and clears cleanly', async () => {
    const dir = makeTempDir();
    const tokenPath = join(dir, 'tokens.json');
    const store = createAtomicFileTokenStore(tokenPath);
    const token = 'cairn_dev_fileToken_abc123';

    await store.setToken({
      origin: 'https://host-a.example.com',
      environmentId: 'env-1',
      token,
    });

    if (process.platform !== 'win32') {
      const mode = statSync(tokenPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    expect(await store.getToken({ origin: 'https://host-a.example.com' })).toBe(token);
    expect(
      await store.getToken({ origin: 'https://host-b.example.com', environmentId: 'env-1' }),
    ).toBe(token);

    const cleared = await store.clearToken({
      origin: 'https://host-a.example.com',
      environmentId: 'env-1',
    });
    expect(cleared).toBe(true);
    expect(
      await store.getToken({ origin: 'https://host-a.example.com', environmentId: 'env-1' }),
    ).toBeNull();
  });

  test('macOS Keychain adapter uses injectable runner and redacts tokens from errors', async () => {
    const entries = new Map<string, string>();
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const parseQuotedArg = (line: string, flag: string): string => {
      const marker = `${flag} "`;
      const start = line.indexOf(marker);
      if (start < 0) return '';
      let out = '';
      for (let i = start + marker.length; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < line.length) {
          i += 1;
          out += line[i];
          continue;
        }
        if (ch === '"') break;
        out += ch;
      }
      return out;
    };
    const runner: KeychainCommandRunner = {
      async run(args, options) {
        calls.push({ args: [...args], stdin: options?.stdin });
        if (args[0] === '-i' && options?.stdin !== undefined) {
          const line = options.stdin.trim();
          if (line.startsWith('add-generic-password ')) {
            const account = parseQuotedArg(line, '-a');
            const value = parseQuotedArg(line, '-w');
            if (account === 'origin:https://fail.example.com') {
              return { exitCode: 1, stdout: '', stderr: `security failed storing ${value}` };
            }
            entries.set(account, value);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
        }
        const cmd = args[0];
        const aIdx = args.indexOf('-a');
        const account = aIdx >= 0 ? (args[aIdx + 1] ?? '') : '';
        if (cmd === 'find-generic-password') {
          const val = entries.get(account);
          if (val === undefined) {
            return { exitCode: 44, stdout: '', stderr: 'not found' };
          }
          return { exitCode: 0, stdout: `${val}\n`, stderr: '' };
        }
        if (cmd === 'delete-generic-password') {
          const existed = entries.delete(account);
          return { exitCode: existed ? 0 : 44, stdout: '', stderr: existed ? '' : 'not found' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unknown command' };
      },
    };

    const store = createMacOsKeychainTokenStore({ service: 'com.cairn.test', runner });
    const secret = 'cairn_dev_keychainSecret_42';
    await store.setToken({
      origin: 'https://mac.example.com',
      environmentId: 'env-mac',
      token: secret,
    });
    expect(
      await store.getToken({ origin: 'https://other.example.com', environmentId: 'env-mac' }),
    ).toBe(secret);
    expect(await store.getToken({ origin: 'https://mac.example.com' })).toBe(secret);

    await expect(
      store.setToken({ origin: 'https://fail.example.com', token: secret }),
    ).rejects.toThrow(/cairn_dev_\[REDACTED\]/);
    try {
      await store.setToken({ origin: 'https://fail.example.com', token: secret });
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }

    expect(
      await store.clearToken({ origin: 'https://mac.example.com', environmentId: 'env-mac' }),
    ).toBe(true);
    expect(
      await store.getToken({ origin: 'https://mac.example.com', environmentId: 'env-mac' }),
    ).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    const interactiveCalls = calls.filter((call) => call.args[0] === '-i');
    expect(interactiveCalls.length).toBeGreaterThan(0);
    for (const call of interactiveCalls) {
      expect(call.args).toEqual(['-i']);
      expect(call.args.join(' ')).not.toContain(secret);
    }

    const defaultDarwin = createDefaultDeviceTokenStore({
      filePath: join(makeTempDir(), 'unused.json'),
      platform: 'darwin',
      keychainRunner: runner,
    });
    expect(defaultDarwin.backend).toBe('keychain');

    const defaultLinux = createDefaultDeviceTokenStore({
      filePath: join(makeTempDir(), 'linux-tokens.json'),
      platform: 'linux',
    });
    expect(defaultLinux.backend).toBe('file');
  });
});

describe('host switch state machine', () => {
  test('completes happy switch to remote and back to local with progress events and cleared journal', async () => {
    const dir = makeTempDir();
    const hostFilePath = join(dir, 'cairn-host.json');
    const tokenStore = createAtomicFileTokenStore(join(dir, 'tokens.json'));
    const events: HostSwitchProgressEvent[] = [];
    const actions: string[] = [];

    const controller = createHostSwitchController({
      hostFilePath,
      tokenStore,
      probeRemote: async (origin) => {
        actions.push(`probe:${origin}`);
        return { ok: true, environmentId: 'env-remote-1' };
      },
      authenticateRemote: async ({ origin, token }) => {
        actions.push(`auth:${origin}:${token !== null}`);
        return { ok: true };
      },
      stopCurrentHost: async () => {
        actions.push('stop');
      },
      startLocalHost: async () => {
        actions.push('start-local');
        return { origin: 'http://127.0.0.1:8787' };
      },
      openHost: async (target) => {
        actions.push(`open:${target.kind}`);
      },
      onProgress: (event) => events.push(event),
    });

    const added = await controller.addRemote({
      url: 'https://remote.example.com:8443',
      label: 'Remote Box',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    await controller.saveDeviceToken({
      origin: 'https://remote.example.com:8443',
      token: 'cairn_dev_validToken_1',
      environmentId: 'env-remote-1',
    });

    const res = await controller.switchTo(added.host.id);
    expect(res.ok).toBe(true);
    expect(controller.getStatus().activeId).toBe(added.host.id);
    expect(actions).toEqual([
      'probe:https://remote.example.com:8443',
      'auth:https://remote.example.com:8443:true',
      'stop',
      'open:remote',
    ]);
    expect(events[0]?.phase).toBe('started');
    expect(events.at(-1)?.phase).toBe('completed');
    expect(loadHostFile(hostFilePath).switch).toBeUndefined();

    const back = await controller.switchTo(LOCAL_HOST_ID);
    expect(back.ok).toBe(true);
    expect(controller.getStatus().activeId).toBe(LOCAL_HOST_ID);
    expect(actions.slice(-3)).toEqual(['stop', 'start-local', 'open:local']);
  });

  test('rolls back cleanly on failed reachability without stopping current host', async () => {
    const dir = makeTempDir();
    const hostFilePath = join(dir, 'cairn-host.json');
    const tokenStore = createAtomicFileTokenStore(join(dir, 'tokens.json'));
    const events: HostSwitchProgressEvent[] = [];
    let stopped = false;
    let opened = false;

    const controller = createHostSwitchController({
      hostFilePath,
      tokenStore,
      probeRemote: async () => ({ ok: false, kind: 'unreachable', detail: 'ECONNREFUSED' }),
      stopCurrentHost: async () => {
        stopped = true;
      },
      startLocalHost: async () => ({ origin: 'http://127.0.0.1:8787' }),
      openHost: async () => {
        opened = true;
      },
      onProgress: (event) => events.push(event),
    });

    const added = await controller.addRemote({
      url: 'https://down.example.com',
      label: 'Down Host',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const res = await controller.switchTo(added.host.id);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.rolledBack).toBe(true);
      expect(res.reason).toEqual({
        kind: 'unreachable',
        origin: 'https://down.example.com',
        detail: 'ECONNREFUSED',
      });
    }
    expect(stopped).toBe(false);
    expect(opened).toBe(false);
    expect(controller.getStatus().activeId).toBe(LOCAL_HOST_ID);
    expect(loadHostFile(hostFilePath).hosts.activeId).toBe(LOCAL_HOST_ID);
    expect(loadHostFile(hostFilePath).switch).toBeUndefined();
    expect(events.at(-1)?.phase).toBe('rolled_back');
  });

  test('rolls back cleanly on invalid token auth rejection and never leaks token in failure events', async () => {
    const dir = makeTempDir();
    const hostFilePath = join(dir, 'cairn-host.json');
    const tokenStore = createAtomicFileTokenStore(join(dir, 'tokens.json'));
    const events: HostSwitchProgressEvent[] = [];
    const secret = 'cairn_dev_revokedSecret_999';
    let stopped = false;

    const controller = createHostSwitchController({
      hostFilePath,
      tokenStore,
      probeRemote: async () => ({ ok: true, environmentId: 'env-auth-1' }),
      authenticateRemote: async ({ token }) => ({
        ok: false,
        status: 401,
        detail: `rejected token ${token ?? ''}`,
      }),
      stopCurrentHost: async () => {
        stopped = true;
      },
      startLocalHost: async () => ({ origin: 'http://127.0.0.1:8787' }),
      openHost: async () => {},
      onProgress: (event) => events.push(event),
    });

    const added = await controller.addRemote({
      url: 'https://auth.example.com',
      label: 'Auth Host',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    await controller.saveDeviceToken({ origin: 'https://auth.example.com', token: secret });

    const res = await controller.switchTo(added.host.id);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.rolledBack).toBe(true);
      expect(res.reason.kind).toBe('auth_rejected');
      expect(JSON.stringify(res.reason)).not.toContain(secret);
    }
    expect(stopped).toBe(false);
    expect(controller.getStatus().activeId).toBe(LOCAL_HOST_ID);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(events.at(-1)?.phase).toBe('rolled_back');
  });

  test('fences concurrent switches: joins duplicate target and serializes different targets', async () => {
    const dir = makeTempDir();
    const hostFilePath = join(dir, 'cairn-host.json');
    const tokenStore = createAtomicFileTokenStore(join(dir, 'tokens.json'));
    let probeCalls = 0;
    const timeline: string[] = [];
    let notifyFirstProbeStarted!: () => void;
    const firstProbeStarted = new Promise<void>((resolve) => {
      notifyFirstProbeStarted = resolve;
    });
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });

    const controller = createHostSwitchController({
      hostFilePath,
      tokenStore,
      probeRemote: async (origin) => {
        probeCalls += 1;
        timeline.push(`probe-start:${origin}`);
        if (origin === 'https://first.example.com') {
          notifyFirstProbeStarted();
          await firstProbeGate;
        }
        timeline.push(`probe-end:${origin}`);
        return { ok: true };
      },
      stopCurrentHost: async () => {
        timeline.push('stop');
      },
      startLocalHost: async () => ({ origin: 'http://127.0.0.1:8787' }),
      openHost: async (target) => {
        timeline.push(`open:${target.kind === 'remote' ? target.origin : 'local'}`);
      },
    });

    const first = await controller.addRemote({ url: 'https://first.example.com', label: 'First' });
    const second = await controller.addRemote({
      url: 'https://second.example.com',
      label: 'Second',
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const p1 = controller.switchTo(first.host.id);
    await firstProbeStarted;

    const duplicate = await controller.switchTo(first.host.id);
    expect(duplicate.ok).toBe(true);
    if (duplicate.ok) {
      expect(duplicate.joined).toBe(true);
    }

    const p2 = controller.switchTo(second.host.id);
    releaseFirstProbe();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(probeCalls).toBe(2);
    expect(timeline).toEqual([
      'probe-start:https://first.example.com',
      'probe-end:https://first.example.com',
      'stop',
      'open:https://first.example.com',
      'probe-start:https://second.example.com',
      'probe-end:https://second.example.com',
      'stop',
      'open:https://second.example.com',
    ]);
    expect(controller.getStatus().activeId).toBe(second.host.id);
  });

  test('persists HostFile atomically with mode 0600 and resumes unfinished journal on restart', () => {
    const dir = makeTempDir();
    const hostFilePath = join(dir, 'cairn-host.json');
    const added = addRemoteHost(createDefaultPersistedHosts(), {
      url: 'https://resume.example.com',
      label: 'Resume Host',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    saveHostFileAtomic(hostFilePath, {
      hosts: added.hosts,
      switch: {
        fromId: LOCAL_HOST_ID,
        toId: added.host.id,
        step: 'stop',
        startedAtMs: 1_700_000_000_000,
      },
    });

    if (process.platform !== 'win32') {
      expect(statSync(hostFilePath).mode & 0o777).toBe(0o600);
    }
    const parsed = hostFileSchema.parse(JSON.parse(readFileSync(hostFilePath, 'utf8')));
    expect(parsed.switch?.toId).toBe(added.host.id);

    const controller = createHostSwitchController({
      hostFilePath,
      tokenStore: createAtomicFileTokenStore(join(dir, 'tokens.json')),
      probeRemote: async () => ({ ok: true }),
      stopCurrentHost: async () => {},
      startLocalHost: async () => ({ origin: 'http://127.0.0.1:8787' }),
      openHost: async () => {},
    });

    const resumed = controller.resumePendingSwitch();
    expect(resumed.hosts.activeId).toBe(added.host.id);
    expect(resumed.switch?.startedAtMs).toBe(1_700_000_000_000);
  });
});
