import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ENV_VARS } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const detached = { kind: 'detached' as const, pid: 4242, serviceFailure: null };
const supervisor = vi.hoisted(() => ({
  startRunner: vi.fn(
    async (): Promise<unknown> => ({
      kind: 'detached',
      pid: 4242,
      serviceFailure: null,
    }),
  ),
  stopRunner: vi.fn(async (): Promise<unknown> => ({ stopped: true, service: null })),
}));

vi.mock('../src/machine/supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/machine/supervisor.js')>()),
  ...supervisor,
}));

const { buildProgram } = await import('../src/cli.js');

describe('cairn start / restart / status enrollment output', () => {
  let home = '';

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
    supervisor.startRunner.mockReset();
    supervisor.startRunner.mockImplementation(async () => detached);
    supervisor.stopRunner.mockReset();
    supervisor.stopRunner.mockImplementation(async () => ({ stopped: true, service: null }));
    if (home) {
      releaseTestTempDir(home);
      home = '';
    }
  });

  it('restarts the runner against the given server and shows the approval link and code', async () => {
    home = makeTestTempDir('cli-restart-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e1',
        url: 'http://10.0.0.5:8787/enroll/e1',
        code: 'K7F3-Q9XM',
        expiresAt: Date.now() + 60_000,
        serverUrl: 'http://10.0.0.5:8787',
      }),
    );
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['restart', '--server', 'http://10.0.0.5:8787/'], {
      from: 'user',
    });

    expect(supervisor.startRunner).toHaveBeenCalledWith({
      home,
      runnerArgv: ['start', '--foreground', '--server', 'http://10.0.0.5:8787/'],
      restart: true,
      rewrite: true,
    });
    const text = out.join('');
    expect(text).toContain(
      `Approve this machine in Cairn: http://10.0.0.5:8787/enroll/e1 (machine name: ${hostname()})`,
    );
    expect(text).toContain('Or enter approval code K7F3-Q9XM in Add Runner.');
  });

  it('waits past 2s for cairn start to write enroll.json and prints both link and 8-char code', async () => {
    home = makeTestTempDir('cli-start-wait-');
    vi.stubEnv(ENV_VARS.home, home);
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    supervisor.startRunner.mockImplementationOnce(async () => {
      setTimeout(() => {
        writeFileSync(
          join(home, 'enroll.json'),
          JSON.stringify({
            enrollId: 'e2',
            url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e2',
            code: 'PRCS-HQND',
            expiresAt: Date.now() + 600_000,
            serverUrl: 'http://127.0.0.1:8787',
          }),
        );
      }, 3_500);
      return detached;
    });

    const running = buildProgram().parseAsync(['start', '--server', 'http://127.0.0.1:8787'], {
      from: 'user',
    });
    await vi.advanceTimersByTimeAsync(4_000);
    await running;

    const text = out.join('');
    expect(text).toContain(
      `Approve this machine in Cairn: http://127.0.0.1:8787/app/machines/authorize?enroll=e2 (machine name: ${hostname()})`,
    );
    expect(text).toContain('Or enter approval code PRCS-HQND in Add Runner.');
  });

  it('prints a cairn logs and status fallback hint when enroll.json has not appeared before timeout', async () => {
    home = makeTestTempDir('cli-start-timeout-');
    vi.stubEnv(ENV_VARS.home, home);
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    const running = buildProgram().parseAsync(['start', '--server', 'http://127.0.0.1:8787'], {
      from: 'user',
    });
    await vi.advanceTimersByTimeAsync(16_000);
    await running;

    const text = out.join('');
    expect(text).toContain('cairn-runner logs');
    expect(text).toContain('cairn-runner status');
  });

  it('does not wait when already enrolled or enrolling via api-key', async () => {
    home = makeTestTempDir('cli-start-fast-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        machineId: 'machine_1234567890123456',
        token: 'a'.repeat(64),
        teamId: 'HWdknEQMzSkT3YMK3JmZC',
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['start'], { from: 'user' });
    expect(out.join('')).not.toContain('cairn-runner logs');

    const apiKeyHome = makeTestTempDir('cli-start-apikey-');
    vi.stubEnv(ENV_VARS.home, apiKeyHome);
    vi.stubEnv(ENV_VARS.apiKey, 'cairn_test');
    out.length = 0;
    try {
      await buildProgram().parseAsync(['start', '--team', 'HWdknEQMzSkT3YMK3JmZC'], {
        from: 'user',
      });
      expect(out.join('')).not.toContain('cairn-runner logs');
      expect(supervisor.startRunner).toHaveBeenLastCalledWith({
        home: apiKeyHome,
        runnerArgv: ['start', '--foreground', '--team', 'HWdknEQMzSkT3YMK3JmZC'],
        restart: false,
        rewrite: true,
        apiKey: 'cairn_test',
      });
    } finally {
      releaseTestTempDir(apiKeyHome);
    }
  });

  it('shows valid pending approval link and code in cairn status and omits expired ones', async () => {
    home = makeTestTempDir('cli-status-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e3',
        url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e3',
        code: 'ABCD-1234',
        expiresAt: Date.now() + 60_000,
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['status'], { from: 'user' });
    const text = out.join('');
    expect(text).toContain('Not enrolled');
    expect(text).toContain('http://127.0.0.1:8787/app/machines/authorize?enroll=e3');
    expect(text).toContain('ABCD-1234');

    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e3',
        url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e3',
        code: 'ABCD-1234',
        expiresAt: Date.now() - 1_000,
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    out.length = 0;
    await buildProgram().parseAsync(['status'], { from: 'user' });
    expect(out.join('')).not.toContain('ABCD-1234');
  });

  function captureOutput() {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    return { out, err };
  }

  function enrolledHome(prefix: string): string {
    const dir = makeTestTempDir(prefix);
    vi.stubEnv(ENV_VARS.home, dir);
    writeFileSync(
      join(dir, 'machine.json'),
      JSON.stringify({
        machineId: 'machine_1234567890123456',
        token: 'a'.repeat(64),
        teamId: 'HWdknEQMzSkT3YMK3JmZC',
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    return dir;
  }

  it('says the Runner now comes back after a reboot, and how to get boot-time start when linger is refused', async () => {
    home = enrolledHome('cli-start-service-');
    const { out, err } = captureOutput();
    supervisor.startRunner.mockImplementationOnce(async () => ({
      kind: 'service',
      noun: 'systemd user service',
      returns: 'starts after a reboot',
      service: {
        kind: 'installed',
        unit: 'cairn-daemon.service',
        own: true,
        pid: 777,
        state: 'started',
        linger: 'refused',
      },
      legacyPid: null,
      user: 'ada',
    }));

    await buildProgram().parseAsync(['start'], { from: 'user' });

    expect(out.join('')).toContain(
      'Started as systemd user service cairn-daemon.service (pid 777); it comes back by itself after a reboot, logout or crash.',
    );
    expect(err.join('')).toContain('sudo loginctl enable-linger ada');
  });

  it('points an older running Runner at cairn restart instead of interrupting it', async () => {
    home = enrolledHome('cli-start-legacy-');
    const { out } = captureOutput();
    supervisor.startRunner.mockImplementationOnce(async () => ({
      kind: 'service',
      noun: 'systemd user service',
      returns: 'starts after a reboot',
      service: {
        kind: 'installed',
        unit: 'cairn-daemon.service',
        own: true,
        pid: 0,
        state: 'next-boot',
        linger: 'on',
      },
      legacyPid: 31337,
      user: 'ada',
    }));

    await buildProgram().parseAsync(['start'], { from: 'user' });

    expect(out.join('')).toContain(
      'Already running (pid 31337) from an older `cairn-runner start`. It now also starts after a reboot; run `cairn-runner restart`',
    );
  });

  it('exits 1 with the systemd error when the service cannot start', async () => {
    home = enrolledHome('cli-start-failed-');
    const { err } = captureOutput();
    supervisor.startRunner.mockImplementationOnce(async () => ({
      kind: 'failed',
      noun: 'systemd user service',
      logsHint: '`cairn-runner logs` and `journalctl --user -u cairn-daemon.service`',
      unit: 'cairn-daemon.service',
      detail: 'Job failed',
    }));

    await buildProgram().parseAsync(['start'], { from: 'user' });

    expect(err.join('')).toContain(
      'Could not start systemd user service cairn-daemon.service: Job failed',
    );
    expect(process.exitCode).toBe(1);
  });

  it('warns that a background process without systemd does not survive a reboot', async () => {
    home = enrolledHome('cli-start-nobus-');
    const { err } = captureOutput();
    supervisor.startRunner.mockImplementationOnce(async () => ({
      kind: 'detached',
      pid: 4242,
      serviceFailure: 'Failed to connect to bus',
    }));

    await buildProgram().parseAsync(['start'], { from: 'user' });

    expect(err.join('')).toContain('will not come back after a reboot or logout');
    expect(err.join('')).toContain('cairn-runner start --foreground');
  });

  it('stop and logout turn the service off for good', async () => {
    home = enrolledHome('cli-stop-');
    const { out } = captureOutput();
    supervisor.stopRunner.mockImplementation(async () => ({
      stopped: true,
      noun: 'systemd user service',
      returns: 'starts after a reboot',
      service: { kind: 'removed', unit: 'cairn-daemon.service', own: true, wasActive: true },
    }));

    await buildProgram().parseAsync(['stop'], { from: 'user' });
    expect(out.join('')).toContain(
      'Stopped. It stays off, also after a reboot, until you run `cairn-runner start`.',
    );

    await buildProgram().parseAsync(['logout'], { from: 'user' });
    expect(supervisor.stopRunner).toHaveBeenCalledTimes(2);
    expect(supervisor.stopRunner).toHaveBeenLastCalledWith(home);
  });
});
