import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIRM_THEN_EXIT = `
  import { writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const h = join(process.env.CAIRN_HOME, 'self-update', 'healthy.json');
  const id = process.env.CAIRN_SELF_UPDATE_ATTEMPT;
  const at = Date.now();
  writeFileSync(h, JSON.stringify({ attemptId: id, version: process.env.CAIRN_SELF_UPDATE_TARGET, status: 'booted', at }));
  writeFileSync(h, JSON.stringify({ attemptId: id, version: process.env.CAIRN_SELF_UPDATE_TARGET, status: 'confirmed', at }));
  setTimeout(() => process.exit(0), 600);
`;

async function setup() {
  const su = await import('../src/self-update.js');
  const suState = await import('../src/self-update/state.js');
  const boot = await import('../src/self-update-bootstrap.js');
  const home = makeTestTempDir('cairn-su-staged-');
  tempDirs.push(home);
  const { versionsDir } = su.selfUpdatePaths(home);
  mkdirSync(versionsDir, { recursive: true });
  const baseEntry = join(home, 'base-cli.mjs');
  writeFileSync(baseEntry, 'process.exit(0);\n');
  const writeSlot = (version: string, script: string) => {
    mkdirSync(join(versionsDir, version, 'dist'), { recursive: true });
    writeFileSync(join(versionsDir, version, 'dist', 'cli.mjs'), script);
  };
  const run = () =>
    boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.700',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
  return { su, suState, home, versionsDir, writeSlot, run };
}

describe('runner self-update staged slot', () => {
  test('confirming the running version keeps a newer slot that is staged for the next swap', async () => {
    const { su, suState, home, versionsDir, writeSlot, run } = await setup();
    writeSlot('0.1.710', CONFIRM_THEN_EXIT);
    writeSlot('0.1.711', '// staged by the running process, not swapped yet\n');
    writeSlot('0.1.705', '// older than previous\n');
    suState.writeSelfUpdateState(home, {
      activeVersion: '0.1.705',
      previousVersion: '0.1.700',
      pending: '0.1.710',
      blocked: {},
      failures: {},
      notice: null,
    });

    expect(await run()).toBe(0);

    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.710');
    expect(existsSync(join(versionsDir, '0.1.711', 'dist', 'cli.mjs'))).toBe(true);
    expect(existsSync(join(versionsDir, '0.1.710', 'dist', 'cli.mjs'))).toBe(true);
    expect(existsSync(join(versionsDir, '0.1.705'))).toBe(true);
  });

  test('confirming still removes slots that are older than the previous version and blocked newer slots', async () => {
    const { suState, home, versionsDir, writeSlot, run } = await setup();
    writeSlot('0.1.710', CONFIRM_THEN_EXIT);
    writeSlot('0.1.690', '// stale\n');
    writeSlot('0.1.712', '// blocked as broken\n');
    suState.writeSelfUpdateState(home, {
      activeVersion: '0.1.705',
      previousVersion: '0.1.700',
      pending: '0.1.710',
      blocked: { '0.1.712': { at: 1, reason: 'smoke' } },
      failures: {},
      notice: null,
    });

    expect(await run()).toBe(0);

    expect(existsSync(join(versionsDir, '0.1.690'))).toBe(false);
    expect(existsSync(join(versionsDir, '0.1.712'))).toBe(false);
  });

  test('confirming keeps a staging directory that is still downloading and removes an abandoned one', async () => {
    const { suState, home, versionsDir, writeSlot, run } = await setup();
    writeSlot('0.1.710', CONFIRM_THEN_EXIT);
    mkdirSync(join(versionsDir, '.staging-0.1.711-1'), { recursive: true });
    const abandoned = join(versionsDir, '.staging-0.1.709-1');
    mkdirSync(abandoned, { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(abandoned, twoHoursAgo, twoHoursAgo);
    suState.writeSelfUpdateState(home, {
      activeVersion: '0.1.705',
      previousVersion: '0.1.700',
      pending: '0.1.710',
      blocked: {},
      failures: {},
      notice: null,
    });

    expect(await run()).toBe(0);

    expect(existsSync(join(versionsDir, '.staging-0.1.711-1'))).toBe(true);
    expect(existsSync(abandoned)).toBe(false);
  });

  test('a pending slot that our own cleanup removed is restaged later, not blocked', async () => {
    const { su, suState, home, run } = await setup();
    suState.writeSelfUpdateState(home, {
      activeVersion: null,
      previousVersion: null,
      pending: '0.1.720',
      blocked: {},
      failures: {},
      notice: null,
    });

    expect(await run()).toBe(0);

    const after = su.readSelfUpdateState(home);
    expect(after.pending).toBeNull();
    expect(after.blocked['0.1.720']).toBeUndefined();
  });

  test('a pending slot that exists without a runner binary is recorded as a failed attempt', async () => {
    const { su, suState, home, versionsDir, run } = await setup();
    mkdirSync(join(versionsDir, '0.1.721', 'dist'), { recursive: true });
    suState.writeSelfUpdateState(home, {
      activeVersion: null,
      previousVersion: null,
      pending: '0.1.721',
      blocked: {},
      failures: {},
      notice: null,
    });

    expect(await run()).toBe(0);

    const after = su.readSelfUpdateState(home);
    expect(after.pending).toBeNull();
    expect(after.failures['0.1.721']?.reason).toBe('missing runner binary in slot');
    expect(after.failures['0.1.721']?.count).toBe(1);
    expect(after.blocked['0.1.721']).toBeUndefined();
  });
});
