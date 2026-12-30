import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineStreamEventSchema } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createOarRuntimeClientFor } from '../../../packages/oar-runtime/src/engine/adapter.js';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's125-oc-accounts-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s125 OpenCode runner accounts, cooldown wire, and runtime adapter', () => {
  it('probes isolated opencode accounts via OAR createOpencodeProviderAuth facade and tracks 5h cooldown', async () => {
    const home = makeTempHome();
    const now = 1_797_066_000_000;
    const mgr = new RunnerAccountsManager({
      home,
      now: () => now,
      runtimes: {
        opencode: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/opencode',
            version: '2.4.1',
          }),
        } as never,
      },
      probeOpencodeAuth: async (_installation, env) => {
        if (env.XDG_DATA_HOME?.includes('oc-db')) {
          return { kind: 'logged_in', account: { displayName: 'Primary' } };
        }
        if (env.XDG_DATA_HOME?.includes('oc-json')) {
          return { kind: 'logged_in', account: { displayName: 'opencode-go' } };
        }
        return { kind: 'logged_out' };
      },
    });

    const acctDb = mgr.ensureAccount('opencode', 'oc-db', 'OpenCode Primary');
    const acctJson = mgr.ensureAccount('opencode', 'oc-json', 'OpenCode Secondary');
    const acctEmpty = mgr.ensureAccount('opencode', 'oc-empty', 'OpenCode Empty');

    const probedDb = await mgr.probeAccount('opencode', acctDb);
    expect(probedDb.state).toBe('signed-in');

    const probedJson = await mgr.probeAccount('opencode', acctJson);
    expect(probedJson.state).toBe('signed-in');

    const probedEmpty = await mgr.probeAccount('opencode', acctEmpty);
    expect(probedEmpty.state).toBe('signed-out');

    const cooldownUntil = now + 5 * 60 * 60 * 1000;
    const wireEvent = machineStreamEventSchema.parse({
      type: 'machine.account.patch',
      vendor: 'opencode',
      accountId: 'oc-db',
      limitedUntil: cooldownUntil,
      cooldownUntil,
    });
    expect(wireEvent.type).toBe('machine.account.patch');

    const patched = mgr.patchAccount('opencode', 'oc-db', {
      limitedUntil: cooldownUntil,
      cooldownUntil,
    });
    const probedLimited = await mgr.probeAccount('opencode', patched);
    expect(probedLimited.state).toBe('limited');
    expect(probedLimited.cooldownUntil).toBe(cooldownUntil);
    expect(probedLimited.limitedUntil).toBe(cooldownUntil);
  });

  it('supports opencode in createOarRuntimeClientFor and clears OPENCODE_AUTH_CONTENT for managed opencode accounts', async () => {
    const client = createOarRuntimeClientFor('opencode' as never);
    expect(typeof client.probeInstallation).toBe('function');
    expect(typeof client.openSession).toBe('function');

    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('opencode', 'oc-1', 'OpenCode 1');
    mgr.setActive('opencode', 'oc-1');

    const resolveEnv = createRuntimeEnvResolver({
      home,
      accounts: mgr,
      fetchCredential: async () => ({ env: {}, allowedProviderIds: [] }),
    });

    const env = await resolveEnv({
      runtime: 'opencode' as never,
      accountId: 'oc-1',
      sessionId: 'sess-oc-1',
      runEpoch: 1,
    });
    expect(env.XDG_DATA_HOME).toBe(join(home, 'accounts', 'opencode', 'oc-1', 'data'));
    expect(env.OPENCODE_AUTH_CONTENT).toBe('');
  });
});
