import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  listLiveModelCatalog,
  resolveTopModelRef,
  validateLiveModelRef,
} from '../src/accounts/providers/top-models.js';
import { machine as machineTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { runnerDispatchAccountEligibility } from '../src/runtime/oar/worker-dispatch-runner-selection.js';
import { loadConfig } from '../src/system/config.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('opencode model prefix, canSignIn:false runner eligibility, and CAIRN_HOST', () => {
  test('listLiveModelCatalog avoids opencode/opencode/ double prefix and validateLiveModelRef resolves both forms', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'linux-runner' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: {
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'opencode',
              installState: 'available',
              version: 'opencode v2.4.1',
              installable: true,
              authState: 'logged_in',
              accountLabel: 'owner@example.com',
              models: [
                {
                  id: 'opencode/deepseek-v4.1-flash-free',
                  name: 'DeepSeek V4.1 Flash Free',
                  free: true,
                },
                { id: 'opencode/iceman-free', name: 'Iceman Free', free: true },
              ],
              probedAt: nowMs(),
            },
          ],
          accounts: {
            opencode: { activeAccountId: null, accounts: [], canSignIn: false },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const catalog = listLiveModelCatalog(s.db, s.team.id, { provider: 'opencode', machineId });
    expect(catalog.models).toContain('opencode/deepseek-v4.1-flash-free');
    expect(catalog.models).not.toContain('opencode/opencode/deepseek-v4.1-flash-free');

    const canonical = validateLiveModelRef(
      s.db,
      s.team.id,
      { provider: 'opencode', modelId: 'deepseek-v4.1-flash-free' },
      { machineId },
    );
    expect(canonical.ok).toBe(true);
    expect(canonical.canonical).toEqual({
      provider: 'opencode',
      modelId: 'opencode/deepseek-v4.1-flash-free',
    });

    const alreadyPrefixed = validateLiveModelRef(
      s.db,
      s.team.id,
      { provider: 'opencode', modelId: 'opencode/deepseek-v4.1-flash-free' },
      { machineId },
    );
    expect(alreadyPrefixed.ok).toBe(true);
    expect(alreadyPrefixed.canonical).toEqual({
      provider: 'opencode',
      modelId: 'opencode/deepseek-v4.1-flash-free',
    });

    expect(
      resolveTopModelRef(s.db, s.team.id, 'opencode/deepseek-v4.1-flash-free', { machineId }),
    ).toEqual({
      provider: 'opencode',
      modelId: 'opencode/deepseek-v4.1-flash-free',
    });
  });

  test('runnerDispatchAccountEligibility allows logged_in canSignIn:false runtime while keeping canSignIn:true fail-closed', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'linux-runner' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: {
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'opencode',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: nowMs(),
            },
            {
              runtime: 'doubao',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: nowMs(),
            },
            {
              runtime: 'claude',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: nowMs(),
            },
          ],
          accounts: {
            opencode: { activeAccountId: null, accounts: [], canSignIn: false },
            doubao: { activeAccountId: null, accounts: [], canSignIn: true },
            claude: { activeAccountId: null, accounts: [], canSignIn: true },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(row).toBeDefined();
    if (!row) return;

    expect(
      runnerDispatchAccountEligibility({ db: s.db, teamId: s.team.id }, row, {
        runtime: 'opencode',
      }),
    ).toEqual({ kind: 'eligible' });

    expect(
      runnerDispatchAccountEligibility({ db: s.db, teamId: s.team.id }, row, {
        runtime: 'claude',
      }),
    ).toEqual({ kind: 'not_signed_in', vendor: 'claude' });

    // Logged-out opencode still fails closed even when canSignIn is false.
    const loggedOutRow = {
      ...row,
      capabilities: {
        ...row.capabilities!,
        runtimes: [
          {
            runtime: 'opencode' as const,
            installState: 'available' as const,
            authState: 'logged_out' as const,
            installable: true,
            probedAt: nowMs(),
          },
        ],
      },
    };
    expect(
      runnerDispatchAccountEligibility({ db: s.db, teamId: s.team.id }, loggedOutRow, {
        runtime: 'opencode',
      }),
    ).toEqual({ kind: 'not_signed_in', vendor: 'opencode' });
  });

  test('loadConfig honors CAIRN_HOST before HOST and defaults to 127.0.0.1', () => {
    withEnv({ CAIRN_HOST: '0.0.0.0', HOST: '127.0.0.2' }, () => {
      expect(loadConfig().host).toBe('0.0.0.0');
    });
    withEnv({ CAIRN_HOST: undefined, HOST: '127.0.0.2' }, () => {
      expect(loadConfig().host).toBe('127.0.0.2');
    });
    withEnv({ CAIRN_HOST: undefined, HOST: undefined }, () => {
      expect(loadConfig().host).toBe('127.0.0.1');
    });
  });
});
