import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunnerStreamHandlers } from '../src/engine/machine-oar-runner/stream-handlers.js';

describe('stream-handlers transcribe error logging (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('logs transcribe relay open failures instead of silently swallowing them', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cairn-stream-transcribe-'));
    dirs.push(home);
    const machineLogs: string[] = [];
    const controller = new AbortController();
    const handlers = createRunnerStreamHandlers({
      paths: {
        home,
        workspacesDir: join(home, 'workspaces'),
      } as never,
      logger: {
        machine: (line: string) => machineLogs.push(line),
      } as never,
      signal: controller.signal,
      machineId: 'm-1',
      serverUrl: 'http://127.0.0.1:8787',
      authHeader: () => {
        throw new Error('missing runner auth token');
      },
      client: {} as never,
      desktop: {} as never,
      taskApps: { liveCount: 0 } as never,
      machineTools: {} as never,
      accounts: {} as never,
      accountProber: {} as never,
      probeCapabilities: async () => ({}) as never,
      presence: {} as never,
      transcribeService: {
        attach: vi.fn(),
      } as never,
    });

    await handlers.callbacks.onTranscribeOpen?.({
      type: 'transcribe.open',
      channel: {
        id: 'ch-transcribe-1',
        sampleRate: 16_000,
        channels: 1,
        hints: [],
      },
    } as never);

    expect(handlers.isRelaysIdle()).toBe(true);
    expect(machineLogs.some((line) => line.includes('ch-transcribe-1'))).toBe(true);
    expect(machineLogs.some((line) => line.includes('missing runner auth token'))).toBe(true);
  });
});
