import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createDaemonLogger } from '../src/machine/log.js';
import { RUNNER_NICE, yieldToServer } from '../src/machine/priority.js';
import { DAEMON_VERSION } from '../src/machine/version.js';

const requireManifest = createRequire(import.meta.url);

function daemonSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? daemonSources(join(directory, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(directory, entry.name)]
        : [],
  );
}

describe('daemon logging: sink resilience and credential redaction', () => {
  test('a log line whose directory disappeared is dropped instead of thrown into the caller', () => {
    const home = makeTestTempDir('cairn-log-vanished-');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const logger = createDaemonLogger({
        logFile: join(home, 'state', 'daemon.log'),
        stdout: true,
      });
      rmSync(join(home, 'state'), { recursive: true, force: true });
      expect(() => logger.machine('the log directory is gone')).not.toThrow();
      expect(stdout.mock.calls.length).toBeGreaterThan(0);
    } finally {
      stdout.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('daemon file and stdout redact credentials in raw and prefixed messages', () => {
    const home = makeTestTempDir('cairn-log-redaction-');
    const token = 'synthetic-daemon-login-token';
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubEnv('CAIRN_TOKEN', token);
    try {
      const logFile = join(home, 'daemon.log');
      const logger = createDaemonLogger({ logFile, stdout: true });
      logger.raw(`failed http://localhost/app#token=${token}`);
      logger.machine(`Authorization: Bearer ${token}`);
      logger.raw(`access denied for ${token}`);
      const outputs = [
        readFileSync(logFile, 'utf8'),
        stdout.mock.calls.map(([line]) => String(line)).join(''),
      ];
      for (const text of outputs) {
        expect(text.includes(token)).toBe(false);
        expect(text.includes('#token=')).toBe(false);
        expect(text).toContain('[REDACTED]');
      }
    } finally {
      stdout.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('DAEMON_VERSION, process priority, and bundle banner hygiene', () => {
  test('DAEMON_VERSION matches package.json', () => {
    const pkg = requireManifest('../package.json') as { version: string };
    expect(DAEMON_VERSION).toBe(pkg.version);
  });

  test('yieldToServer lowers priority and ignores host EPERM', () => {
    const calls: [number, number][] = [];
    yieldToServer((pid, priority) => calls.push([pid, priority]));
    expect(calls).toEqual([[0, RUNNER_NICE]]);
    expect(RUNNER_NICE).toBeGreaterThan(0);
    expect(() =>
      yieldToServer(() => {
        throw new Error('EPERM');
      }),
    ).not.toThrow();
  });

  test('no daemon source redeclares what the bundle banner already declares', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const clashing = daemonSources(root).filter((file) =>
      /import\s*\{[^}]*\bcreateRequire\b(?!\s+as\b)[^}]*\}\s*from\s*['"](node:)?module['"]/.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(clashing).toEqual([]);
  });
});
