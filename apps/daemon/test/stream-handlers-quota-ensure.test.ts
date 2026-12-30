import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineStreamEventSchema } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunnerStreamHandlers } from '../src/engine/machine-oar-runner/stream-handlers.js';

describe('event quota ensure stream scoping', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  async function makeHandlers(ensureFreshQuota = vi.fn()) {
    const home = await mkdtemp(join(tmpdir(), 'cairn-quota-ensure-'));
    dirs.push(home);
    const controller = new AbortController();
    const handlers = createRunnerStreamHandlers({
      paths: { home, workspacesDir: join(home, 'workspaces') } as never,
      logger: { machine: () => {} } as never,
      signal: controller.signal,
      machineId: 'm-1',
      serverUrl: 'http://127.0.0.1:8787',
      authHeader: () => 'Bearer test',
      client: {} as never,
      desktop: {} as never,
      taskApps: { liveCount: 0 } as never,
      machineTools: {} as never,
      accounts: { ensureFreshQuota } as never,
      accountProber: {} as never,
      probeCapabilities: async () => ({}) as never,
      presence: {} as never,
      transcribeService: { attach: vi.fn() } as never,
    });
    return { handlers, ensureFreshQuota };
  }

  it('preserves accountIds on the wire schema and forwards them to ensureFreshQuota', async () => {
    const parsed = machineStreamEventSchema.parse({
      type: 'machine.account.ensure_quota_fresh',
      vendor: 'antigravity',
      trigger: 'manual_refresh',
      accountIds: ['acct-a', 'acct-b'],
    });
    if (parsed.type !== 'machine.account.ensure_quota_fresh') {
      throw new Error('expected machine.account.ensure_quota_fresh event');
    }
    expect(parsed.accountIds).toEqual(['acct-a', 'acct-b']);

    const { handlers, ensureFreshQuota } = await makeHandlers();
    handlers.callbacks.onAccountEnsureQuotaFresh?.(parsed);
    expect(ensureFreshQuota).toHaveBeenCalledWith({
      vendor: 'antigravity',
      trigger: 'manual_refresh',
      accountIds: ['acct-a', 'acct-b'],
    });

    const doubaoParsed = machineStreamEventSchema.parse({
      type: 'machine.account.ensure_quota_fresh',
      vendor: 'doubao',
      trigger: 'manual_refresh',
    });
    if (doubaoParsed.type !== 'machine.account.ensure_quota_fresh') {
      throw new Error('expected machine.account.ensure_quota_fresh event');
    }
    handlers.callbacks.onAccountEnsureQuotaFresh?.(doubaoParsed);
    expect(ensureFreshQuota).toHaveBeenLastCalledWith({
      vendor: 'doubao',
      trigger: 'manual_refresh',
    });
  });

  it('omits vendor and accountIds when not specified so manager fans out, and bounds accountIds list size', async () => {
    const parsed = machineStreamEventSchema.parse({
      type: 'machine.account.ensure_quota_fresh',
      trigger: 'panel_open',
    });
    if (parsed.type !== 'machine.account.ensure_quota_fresh') {
      throw new Error('expected machine.account.ensure_quota_fresh event');
    }
    const { handlers, ensureFreshQuota } = await makeHandlers();
    handlers.callbacks.onAccountEnsureQuotaFresh?.(parsed);
    expect(ensureFreshQuota).toHaveBeenCalledTimes(1);
    expect(ensureFreshQuota).toHaveBeenCalledWith({
      trigger: 'panel_open',
    });

    const tooMany = machineStreamEventSchema.safeParse({
      type: 'machine.account.ensure_quota_fresh',
      accountIds: Array.from({ length: 65 }, (_, i) => 'acct-' + String(i)),
    });
    expect(tooMany.success).toBe(false);
  });
});
