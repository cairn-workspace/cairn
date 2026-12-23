import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const nodeBinary = vi.hoisted(() => ({ missing: false }));
vi.mock('@cairn/shared/node-exec-path', () => ({
  nodeExecPath: () => (nodeBinary.missing ? '/nonexistent/cairn-test/node' : process.execPath),
}));

const tempDirs: string[] = [];
afterEach(() => {
  nodeBinary.missing = false;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RECORD_RUN = `
  import { appendFileSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const home = process.env.CAIRN_HOME;
  const id = process.env.CAIRN_BOOTSTRAP_ID;
  appendFileSync(join(home, 'ran.log'), id + '\\n');
  const confirm = () => writeFileSync(
    join(home, 'self-update', 'bootstrap-healthy.json'),
    JSON.stringify({ attemptId: process.env.CAIRN_BOOTSTRAP_ATTEMPT, at: Date.now() }),
  );
`;
const CONFIRM_AND_EXIT = (code: number) => `${RECORD_RUN}\nconfirm();\nprocess.exit(${code});\n`;
const CRASH_BEFORE_CONFIRM = `${RECORD_RUN}\nprocess.exit(3);\n`;
const HANG_BEFORE_CONFIRM = `${RECORD_RUN}\nsetInterval(() => {}, 1000);\n`;

async function setup() {
  const su = await import('../src/self-update.js');
  const suState = await import('../src/self-update/state.js');
  const shim = await import('../src/self-update-shim.js');
  const boot = await import('../src/self-update-bootstrap.js');
  const home = makeTestTempDir('cairn-su-handoff-');
  tempDirs.push(home);
  const { versionsDir } = su.selfUpdatePaths(home);
  mkdirSync(versionsDir, { recursive: true });
  const baseEntry = join(home, 'base-cli.mjs');
  writeFileSync(baseEntry, 'process.exit(0);\n');
  const writeSlot = (version: string, script: string, bootstrapProtocol: number | null = 1) => {
    mkdirSync(join(versionsDir, version, 'dist'), { recursive: true });
    const probe =
      bootstrapProtocol === null
        ? 'if (process.argv.includes("--bootstrap-protocol")) process.exit(2);\n'
        : `if (process.argv.includes("--bootstrap-protocol")) { console.log(${bootstrapProtocol}); process.exit(0); }\n`;
    writeFileSync(join(versionsDir, version, 'dist', 'cli.mjs'), `${probe}${script}`);
  };
  const seed = (patch: Partial<ReturnType<typeof suState.emptySelfUpdateState>>) =>
    suState.writeSelfUpdateState(home, { ...suState.emptySelfUpdateState(), ...patch });
  const seedShim = (state: { confirmed: string | null }) =>
    writeFileSync(
      join(su.selfUpdatePaths(home).root, 'bootstrap.json'),
      JSON.stringify({ ...state, blocked: {} }),
    );
  const builtinRuns: number[] = [];
  const runShim = (
    extra: Partial<Parameters<typeof shim.runBootstrapShim>[0]> = {},
    builtinCode = 0,
  ) =>
    shim.runBootstrapShim({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      runBuiltin: async () => {
        builtinRuns.push(Date.now());
        return builtinCode;
      },
      ...extra,
    });
  const ran = () =>
    existsSync(join(home, 'ran.log'))
      ? readFileSync(join(home, 'ran.log'), 'utf8').trim().split('\n')
      : [];
  return {
    su,
    shim,
    boot,
    home,
    versionsDir,
    writeSlot,
    seed,
    seedShim,
    runShim,
    builtinRuns,
    ran,
  };
}

describe('bootstrap shim: a new bootstrap is promoted only after it confirms', () => {
  test('a healthy new bootstrap is launched in place of the built-in one and becomes the confirmed one', async () => {
    const { shim, home, writeSlot, seed, runShim, builtinRuns, ran } = await setup();
    writeSlot('0.1.901', CONFIRM_AND_EXIT(0));
    seed({ pending: '0.1.901' });

    const code = await runShim();

    expect(code).toBe(0);
    expect(ran()).toEqual(['0.1.901']);
    expect(builtinRuns).toHaveLength(0);
    expect(shim.readShimState(home).confirmed).toBe('0.1.901');
  });

  test('a new bootstrap that dies before confirming is blocked and the built-in one runs instead', async () => {
    const { shim, home, writeSlot, seed, runShim, builtinRuns, ran } = await setup();
    writeSlot('0.1.901', CRASH_BEFORE_CONFIRM);
    seed({ pending: '0.1.901' });

    const code = await runShim({}, 7);

    expect(code).toBe(7);
    expect(ran()).toEqual(['0.1.901']);
    expect(builtinRuns).toHaveLength(1);
    const state = shim.readShimState(home);
    expect(state.confirmed).toBeNull();
    expect(Object.keys(state.blocked)).toEqual(['0.1.901']);
  });

  test('the previously confirmed bootstrap stays runnable when the new one is bad', async () => {
    const { shim, home, writeSlot, seed, seedShim, runShim, builtinRuns, ran } = await setup();
    writeSlot('0.1.900', CONFIRM_AND_EXIT(0));
    writeSlot('0.1.901', CRASH_BEFORE_CONFIRM);
    seed({ activeVersion: '0.1.900', pending: '0.1.901' });
    seedShim({ confirmed: '0.1.900' });

    const code = await runShim();

    expect(code).toBe(0);
    expect(ran()).toEqual(['0.1.901', '0.1.900']);
    expect(builtinRuns).toHaveLength(0);
    expect(shim.readShimState(home).confirmed).toBe('0.1.900');
    expect(Object.keys(shim.readShimState(home).blocked)).toEqual(['0.1.901']);
  });

  test('a bootstrap that hangs without confirming is killed at its deadline and rolled back', async () => {
    const { shim, home, writeSlot, seed, runShim, builtinRuns } = await setup();
    writeSlot('0.1.901', HANG_BEFORE_CONFIRM);
    seed({ pending: '0.1.901' });

    const code = await runShim({ confirmDeadlineMs: 800, killGraceMs: 200 });

    expect(code).toBe(0);
    expect(builtinRuns).toHaveLength(1);
    expect(shim.readShimState(home).blocked['0.1.901']?.reason).toContain('deadline');
  });

  test('a bootstrap that reports an internal error after confirming is blocked too', async () => {
    const { shim, home, writeSlot, seed, seedShim, runShim, builtinRuns } = await setup();
    writeSlot('0.1.900', CONFIRM_AND_EXIT(77));
    seed({ activeVersion: '0.1.900' });
    seedShim({ confirmed: '0.1.900' });

    await runShim();

    expect(builtinRuns).toHaveLength(1);
    expect(shim.readShimState(home).confirmed).toBeNull();
    expect(Object.keys(shim.readShimState(home).blocked)).toEqual(['0.1.900']);
  });

  test('a confirmed bootstrap passing its runner exit code through is not blamed', async () => {
    const { shim, home, writeSlot, seed, runShim, builtinRuns } = await setup();
    writeSlot('0.1.901', CONFIRM_AND_EXIT(3));
    seed({ pending: '0.1.901' });

    const code = await runShim();

    expect(code).toBe(3);
    expect(builtinRuns).toHaveLength(0);
    expect(shim.readShimState(home).blocked).toEqual({});
    expect(shim.readShimState(home).confirmed).toBe('0.1.901');
  });

  test('a hand-off exit relaunches with whichever bootstrap the disk state now names', async () => {
    const { su, home, writeSlot, seed, runShim, ran } = await setup();
    const flipPendingThenHandOff = `${RECORD_RUN}
      import { readFileSync } from 'node:fs';
      confirm();
      const file = join(home, 'self-update', 'state.json');
      const state = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...state, pending: '0.1.901' }));
      process.exit(76);
    `;
    writeSlot('0.1.900', flipPendingThenHandOff);
    writeSlot('0.1.901', CONFIRM_AND_EXIT(0));
    seed({ activeVersion: '0.1.900' });

    const code = await runShim();

    expect(code).toBe(0);
    expect(ran()).toEqual(['0.1.900', '0.1.901']);
    expect(su.readSelfUpdateState(home).pending).toBe('0.1.901');
  });
});

describe('bootstrap shim: what counts as a bootstrap candidate', () => {
  test('slots without the current bootstrap protocol never run as bootstrap', async () => {
    const { writeSlot, seed, runShim, builtinRuns, ran } = await setup();
    writeSlot('0.1.901', CONFIRM_AND_EXIT(0), null);
    writeSlot('0.1.902', CONFIRM_AND_EXIT(0), 2);
    seed({ activeVersion: '0.1.901', pending: '0.1.902' });

    await runShim();

    expect(ran()).toEqual([]);
    expect(builtinRuns).toHaveLength(1);
  });

  test('a version the supervisor already blocked is not used as bootstrap', async () => {
    const { writeSlot, seed, runShim, builtinRuns, ran } = await setup();
    writeSlot('0.1.901', CONFIRM_AND_EXIT(0));
    seed({
      activeVersion: '0.1.901',
      blocked: { '0.1.901': { at: 1, reason: 'x' } },
    });

    await runShim();

    expect(ran()).toEqual([]);
    expect(builtinRuns).toHaveLength(1);
  });

  test('a node binary that cannot be spawned falls back to the built-in bootstrap without blaming the slot', async () => {
    const { shim, home, writeSlot, seed, runShim, builtinRuns } = await setup();
    writeSlot('0.1.901', CONFIRM_AND_EXIT(0));
    seed({ pending: '0.1.901' });
    nodeBinary.missing = true;

    const code = await runShim();

    expect(code).toBe(0);
    expect(builtinRuns).toHaveLength(1);
    expect(shim.readShimState(home).blocked).toEqual({});
  });

  test('a block recorded for a slot that was pruned is forgotten', async () => {
    const { shim, home, su, runShim } = await setup();
    writeFileSync(
      join(su.selfUpdatePaths(home).root, 'bootstrap.json'),
      JSON.stringify({ confirmed: null, blocked: { '0.1.880': { at: 1, reason: 'old' } } }),
    );

    await runShim();

    expect(shim.readShimState(home).blocked).toEqual({});
  });
});

describe('bootstrap supervisor running from a slot', () => {
  test('hands off to the bootstrap of the version it is about to swap to', async () => {
    const { su, shim, boot, home, writeSlot, seed } = await setup();
    const swap = `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const file = join(process.env.CAIRN_HOME, 'self-update', 'state.json');
      const state = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...state, pending: '0.1.902' }));
      process.exit(75);
    `;
    writeSlot('0.1.901', swap);
    writeSlot('0.1.902', 'process.exit(0);\n');
    seed({ activeVersion: '0.1.901' });
    let confirms = 0;

    const code = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      supervisor: { id: '0.1.901', confirm: () => (confirms += 1) },
    });

    expect(code).toBe(shim.BOOTSTRAP_HANDOFF_EXIT_CODE);
    expect(confirms).toBeGreaterThan(0);
    expect(su.readSelfUpdateState(home).pending).toBe('0.1.902');
  });

  test('keeps running the swap itself when the next version has no bootstrap of its own', async () => {
    const { su, boot, home, writeSlot, seed } = await setup();
    const swap = `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const file = join(process.env.CAIRN_HOME, 'self-update', 'state.json');
      const state = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...state, pending: '0.1.902' }));
      process.exit(75);
    `;
    writeSlot('0.1.901', swap);
    writeSlot(
      '0.1.902',
      `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      for (const status of ['booted', 'confirmed']) {
        writeFileSync(join(process.env.CAIRN_HOME, 'self-update', 'healthy.json'), JSON.stringify({ attemptId: process.env.CAIRN_SELF_UPDATE_ATTEMPT, version: '0.1.902', status, at: Date.now() }));
      }
      setTimeout(() => process.exit(0), 500);
    `,
      null,
    );
    seed({ activeVersion: '0.1.901' });

    const code = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      supervisor: { id: '0.1.901', confirm: () => {} },
    });

    expect(code).toBe(0);
    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.902');
  });

  test('the child it launches does not inherit the bootstrap variables', async () => {
    const { boot, home, writeSlot, seed } = await setup();
    writeSlot(
      '0.1.901',
      `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      writeFileSync(join(process.env.CAIRN_HOME, 'child-env.json'), JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('CAIRN_BOOTSTRAP'))));
      process.exit(0);
    `,
      null,
    );
    seed({ activeVersion: '0.1.901' });

    await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: {
        ...process.env,
        CAIRN_HOME: home,
        CAIRN_BOOTSTRAP_ID: '0.1.901',
        CAIRN_BOOTSTRAP_ROLE: 'supervisor',
      },
    });

    expect(JSON.parse(readFileSync(join(home, 'child-env.json'), 'utf8'))).toEqual([]);
  });

  test('promoting a version keeps the confirmed bootstrap slot so it can still be rolled back to', async () => {
    const { su, boot, home, versionsDir, writeSlot, seed, seedShim } = await setup();
    writeSlot('0.1.890', 'process.exit(0);\n');
    writeSlot('0.1.899', 'process.exit(0);\n');
    writeSlot(
      '0.1.901',
      `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      for (const status of ['booted', 'confirmed']) {
        writeFileSync(join(process.env.CAIRN_HOME, 'self-update', 'healthy.json'), JSON.stringify({ attemptId: process.env.CAIRN_SELF_UPDATE_ATTEMPT, version: '0.1.901', status, at: Date.now() }));
      }
      setTimeout(() => process.exit(0), 600);
    `,
      null,
    );
    seed({ activeVersion: '0.1.899', pending: '0.1.901' });
    seedShim({ confirmed: '0.1.890' });

    await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.880',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });

    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.901');
    expect(existsSync(join(versionsDir, '0.1.890'))).toBe(true);
  });
});

describe('a draining child is never orphaned by its supervisor', () => {
  test('a stop signal returns only after the child that is still draining has exited', async () => {
    const { boot, home, writeSlot, seed } = await setup();
    writeSlot(
      '0.1.901',
      `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.on('SIGTERM', () => {
        setTimeout(() => {
          writeFileSync(join(process.env.CAIRN_HOME, 'drained'), String(Date.now()));
          process.exit(0);
        }, 1500);
      });
      writeFileSync(join(process.env.CAIRN_HOME, 'child-up'), '1');
      setInterval(() => {}, 1000);
    `,
      null,
    );
    seed({ activeVersion: '0.1.901' });

    const running = boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
    while (!existsSync(join(home, 'child-up'))) await new Promise((r) => setTimeout(r, 50));
    process.emit('SIGTERM');
    await running;

    expect(existsSync(join(home, 'drained'))).toBe(true);
  });

  test('a hand-off is only requested once the child has exited', async () => {
    const { shim, boot, home, writeSlot, seed } = await setup();
    const swapAfterDrain = `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      setTimeout(() => {
        const file = join(process.env.CAIRN_HOME, 'self-update', 'state.json');
        const state = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(file, JSON.stringify({ ...state, pending: '0.1.902' }));
        writeFileSync(join(process.env.CAIRN_HOME, 'child-exited'), '1');
        process.exit(75);
      }, 800);
    `;
    writeSlot('0.1.901', swapAfterDrain);
    writeSlot('0.1.902', 'process.exit(0);\n');
    seed({ activeVersion: '0.1.901' });

    const code = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: join(home, 'base-cli.mjs'),
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      supervisor: { id: '0.1.901', confirm: () => {} },
    });

    expect(code).toBe(shim.BOOTSTRAP_HANDOFF_EXIT_CODE);
    expect(existsSync(join(home, 'child-exited'))).toBe(true);
  });
});

describe('the real cli answers the protocol probe', () => {
  test('--bootstrap-protocol prints the protocol this build speaks and nothing else', async () => {
    const { BOOTSTRAP_PROTOCOL } = await import('../src/self-update-shim.js');
    const out = execFileSync(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, '../src/cli.ts'), '--bootstrap-protocol'],
      { encoding: 'utf8', env: { ...process.env, CAIRN_SELF_UPDATE_CHILD: '1' } },
    );
    expect(out.trim()).toBe(String(BOOTSTRAP_PROTOCOL));
  });
});

describe('launcher/slot contract (frozen once installed bases carry it)', () => {
  test('names, exit codes and file layout the installed shim and a slot supervisor agree on', async () => {
    const shim = await import('../src/self-update-shim.js');
    expect(shim.BOOTSTRAP_PROTOCOL).toBe(1);
    expect(shim.BOOTSTRAP_HANDOFF_EXIT_CODE).toBe(76);
    expect(shim.BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE).toBe(77);
    expect(shim.BOOTSTRAP_SUPERVISOR_ROLE).toBe('supervisor');
    expect(shim.BOOTSTRAP_ENV).toEqual({
      role: 'CAIRN_BOOTSTRAP_ROLE',
      attempt: 'CAIRN_BOOTSTRAP_ATTEMPT',
      id: 'CAIRN_BOOTSTRAP_ID',
      baseEntry: 'CAIRN_BOOTSTRAP_BASE_ENTRY',
      baseVersion: 'CAIRN_BOOTSTRAP_BASE_VERSION',
    });
    const su = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-contract-');
    tempDirs.push(home);
    expect(su.selfUpdatePaths(home).root).toBe(join(home, 'self-update'));
    expect(su.selfUpdatePaths(home).versionsDir).toBe(join(home, 'self-update', 'versions'));
    expect(su.selfUpdatePaths(home).stateFile).toBe(join(home, 'self-update', 'state.json'));
    shim.writeBootstrapConfirmation(home, 'a1');
    expect(
      JSON.parse(readFileSync(join(home, 'self-update', 'bootstrap-healthy.json'), 'utf8'))
        .attemptId,
    ).toBe('a1');
  });
});
