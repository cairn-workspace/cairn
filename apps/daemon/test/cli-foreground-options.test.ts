import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { foregroundRunnerOptions } from '../src/machine/cli-foreground-options.js';
import { loadDaemonConfig } from '../src/machine/config.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('cli-foreground-options', () => {
  it('builds foreground options with desktop-managed autoUpdate report', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-fg-'));
    tempDirs.push(home);
    const paths = statePaths(home);
    const config = loadDaemonConfig({ serverUrl: 'http://127.0.0.1:4199' });
    const logger = createDaemonLogger({ stdout: false });
    const ac = new AbortController();
    const opts = foregroundRunnerOptions({
      config,
      paths,
      logger,
      signal: ac.signal,
      managedByDesktop: true,
    });
    expect(opts.release?.autoUpdate()).toEqual({
      supported: false,
      state: 'unsupported',
      reason: 'managed-by-desktop',
    });
    expect(opts.worker?.adapter).toBeDefined();
  });
});

describe('a worker asks for its credentials', () => {
  const request = { sessionId: 's-1', runEpoch: 2, requestId: 'cred-s-1-2' };
  const granted = { env: { A_NAME: 'a value' } };

  function runner(answers: Array<() => Response>) {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-fg-'));
    tempDirs.push(home);
    const paths = statePaths(home);
    saveMachineJson(paths, {
      machineId: 'm-1',
      teamId: 'team-1',
      token: 'a'.repeat(64),
      serverUrl: 'http://127.0.0.1:4199',
    });
    const stop = new AbortController();
    let calls = 0;
    const options = foregroundRunnerOptions({
      config: loadDaemonConfig({ serverUrl: 'http://127.0.0.1:4199' }),
      paths,
      logger: createDaemonLogger({ stdout: false }),
      signal: stop.signal,
      fetchImpl: async () => {
        const answer = answers[Math.min(calls, answers.length - 1)];
        calls += 1;
        if (answer === undefined) throw new Error('no answer left');
        return answer();
      },
    });
    const ask = async () => {
      if (options.fetchCredential === undefined) throw new Error('no fetchCredential');
      return options.fetchCredential(request);
    };
    return { ask, stop, calls: () => calls };
  }
  const away = () => {
    throw new TypeError('fetch failed');
  };

  it('waits for a server that is restarting', async () => {
    const { ask, calls } = runner([
      away,
      () => new Response('starting', { status: 503 }),
      () => Response.json(granted),
    ]);
    await expect(ask()).resolves.toEqual(granted);
    expect(calls()).toBe(3);
  });

  it('takes a refusal as the answer', async () => {
    const { ask, calls } = runner([
      () => Response.json({ code: 'session_closed' }, { status: 409 }),
    ]);
    await expect(ask()).rejects.toThrow('session_closed');
    expect(calls()).toBe(1);
  });

  it('stops waiting when the runner stops', async () => {
    const { ask, stop } = runner([away]);
    const asked = ask();
    stop.abort();
    await expect(asked).rejects.toThrow('fetch failed');
  });
});
