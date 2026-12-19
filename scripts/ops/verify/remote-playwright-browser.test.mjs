import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const guard = join(import.meta.dirname, 'run-remote-with-browser.sh');
const load = () => import('./ensure-playwright-browser.mjs');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function executable(browser) {
  mkdirSync(dirname(browser.executablePath), { recursive: true });
  writeFileSync(browser.executablePath, 'browser');
  chmodSync(browser.executablePath, 0o755);
  writeFileSync(browser.markerPath, '');
}

function browserFixture(root, revision = '1234') {
  const directory = join(root, 'browsers', `chromium_headless_shell-${revision}`);
  return {
    name: 'chromium-headless-shell',
    revision,
    executablePath: join(directory, 'headless-shell'),
    markerPath: join(directory, 'INSTALLATION_COMPLETE'),
    lockPath: join(root, 'locks', `${revision}.lock`),
  };
}

test('remote command wrapper stops before the command when the browser guard fails', () => {
  const root = makeTestTempDir('remote-browser-wrapper-');
  try {
    const bin = join(root, 'bin');
    const marker = join(root, 'marker');
    const argsFile = join(root, 'args');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'node'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$GUARD_ARGS"\nexit "$GUARD_STATUS"\n',
    );
    chmodSync(join(bin, 'node'), 0o755);
    const run = (status) =>
      spawnSync('sh', [guard, 'tw-dev', 'sh', '-c', 'printf ran > "$MARKER"; exit 23'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GUARD_ARGS: argsFile,
          GUARD_STATUS: String(status),
          MARKER: marker,
        },
      });
    const failed = run(7);
    assert.equal(failed.status, 7);
    assert.equal(existsSync(marker), false);
    assert.match(readFileSync(argsFile, 'utf8'), /--host\ntw-dev/);
    assert.match(readFileSync(argsFile, 'utf8'), /ensure-playwright-browser\.mjs/);

    const passedGuard = run(0);
    assert.equal(passedGuard.status, 23);
    assert.equal(readFileSync(marker, 'utf8'), 'ran');
  } finally {
    releaseTestTempDir(root);
  }
});

test('missing browser installs only chromium-headless-shell and a ready browser skips installation', async () => {
  const { ensureChromiumHeadlessShell, PLAYWRIGHT_INSTALL_COMMAND } = await load();
  assert.deepEqual(PLAYWRIGHT_INSTALL_COMMAND, [
    'pnpm',
    'exec',
    'playwright',
    'install',
    'chromium-headless-shell',
  ]);
  const root = makeTestTempDir('remote-browser-install-');
  try {
    const browser = browserFixture(root);
    const calls = [];
    const lines = [];
    const options = {
      browser,
      host: 'tw-dev',
      install: async (input) => {
        calls.push(input);
        executable(browser);
      },
      log: (line) => lines.push(line),
    };
    assert.deepEqual(await ensureChromiumHeadlessShell(options), {
      ok: true,
      installed: true,
      browser,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, process.cwd());
    assert.match(lines.join('\n'), /tw-dev.*revision 1234/);
    assert.equal((await ensureChromiumHeadlessShell(options)).installed, false);
    assert.equal(calls.length, 1);
  } finally {
    releaseTestTempDir(root);
  }
});

test('two lanes share one install and a revision change installs the new revision', async () => {
  const { ensureChromiumHeadlessShell } = await load();
  const root = makeTestTempDir('remote-browser-lock-');
  try {
    const browser = browserFixture(root);
    let unblock;
    let calls = 0;
    const install = async () => {
      calls += 1;
      if (calls === 1)
        await new Promise((resolve) => {
          unblock = resolve;
        });
      executable(browser);
    };
    const options = {
      browser,
      host: 'tw-dev',
      install,
      pollMs: 5,
      timeoutMs: 2_000,
      log: () => {},
    };
    const first = ensureChromiumHeadlessShell(options);
    const second = ensureChromiumHeadlessShell(options);
    await delay(30);
    assert.equal(calls, 1);
    unblock();
    assert.deepEqual(
      (await Promise.all([first, second])).map((result) => result.ok),
      [true, true],
    );
    assert.equal(calls, 1);

    const upgraded = browserFixture(root, '5678');
    const upgradedResult = await ensureChromiumHeadlessShell({
      browser: upgraded,
      host: 'tw-dev',
      install: async () => executable(upgraded),
      log: () => {},
    });
    assert.equal(upgradedResult.installed, true);
    assert.equal(existsSync(upgraded.executablePath), true);
  } finally {
    releaseTestTempDir(root);
  }
});

test('disk-full install failure is one line naming the host and revision', async () => {
  const { ensureChromiumHeadlessShell, playwrightBrowserFailure } = await load();
  const root = makeTestTempDir('remote-browser-full-');
  try {
    const browser = browserFixture(root);
    const result = await ensureChromiumHeadlessShell({
      browser,
      host: 'tw-dev',
      install: async () => ({ status: 1, stderr: 'download failed: ENOSPC\n' }),
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /disk full/);
    const line = playwrightBrowserFailure({ host: 'tw-dev', browser, reason: result.reason });
    assert.equal(line.split('\n').length, 1);
    assert.match(line, /tw-dev/);
    assert.match(line, /chromium-headless-shell revision 1234/);
    assert.match(line, /Specs were not run/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a dead installer lock is reclaimed and a false-success install still blocks', async () => {
  const { ensureChromiumHeadlessShell } = await load();
  const root = makeTestTempDir('remote-browser-stale-');
  try {
    const browser = browserFixture(root);
    mkdirSync(browser.lockPath, { recursive: true });
    writeFileSync(join(browser.lockPath, 'pid'), '2147483647');
    const recovered = await ensureChromiumHeadlessShell({
      browser,
      host: 'tw-dev',
      install: async () => executable(browser),
      log: () => {},
    });
    assert.equal(recovered.ok, true);

    const missing = browserFixture(root, '9999');
    const blocked = await ensureChromiumHeadlessShell({
      browser: missing,
      host: 'tw-dev',
      install: async () => {},
      log: () => {},
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /without providing revision 9999/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('revision and executable path come from the installed @playwright/test dependency', async () => {
  const { resolveChromiumHeadlessShell } = await load();
  const root = makeTestTempDir('remote-browser-resolve-');
  try {
    const testPackage = join(root, 'node_modules', '@playwright', 'test');
    const core = join(testPackage, 'node_modules', 'playwright-core');
    const directory = join(root, 'expected-shell');
    mkdirSync(testPackage, { recursive: true });
    mkdirSync(join(core, 'lib'), { recursive: true });
    writeFileSync(join(testPackage, 'package.json'), JSON.stringify({ main: 'index.js' }));
    writeFileSync(join(testPackage, 'index.js'), '');
    writeFileSync(
      join(core, 'package.json'),
      JSON.stringify({
        main: 'index.js',
        type: 'module',
        exports: { './lib/coreBundle': './lib/coreBundle.js' },
      }),
    );
    writeFileSync(join(core, 'index.js'), '');
    writeFileSync(
      join(core, 'lib', 'coreBundle.js'),
      `export const registry = {
        registry: {
          findExecutable(name) {
            if (name !== 'chromium-headless-shell') throw new Error(name);
            return { name, revision: '4321', directory: ${JSON.stringify(directory)}, executablePath: () => ${JSON.stringify(join(directory, 'headless-shell'))} };
          },
        },
        browserDirectoryToMarkerFilePath: (dir) => dir + '/INSTALLATION_COMPLETE',
      };\n`,
    );
    assert.deepEqual(await resolveChromiumHeadlessShell({ cwd: root }), {
      name: 'chromium-headless-shell',
      revision: '4321',
      executablePath: join(directory, 'headless-shell'),
      markerPath: join(directory, 'INSTALLATION_COMPLETE'),
    });
  } finally {
    releaseTestTempDir(root);
  }
});

test('the installed Playwright bundle resolves through its real exported namespace', async (t) => {
  const { resolveChromiumHeadlessShell } = await load();
  let browser;
  try {
    browser = await resolveChromiumHeadlessShell();
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND') {
      t.skip('workspace dependencies are not installed');
      return;
    }
    throw error;
  }
  assert.equal(browser.name, 'chromium-headless-shell');
  assert.match(browser.revision, /^\d+$/);
  assert.equal(isAbsolute(browser.executablePath), true);
  assert.equal(isAbsolute(browser.markerPath), true);
});
