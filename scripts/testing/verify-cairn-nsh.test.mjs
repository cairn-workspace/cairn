import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SKILL_DIR = join(ROOT, '.agents', 'skills', 'verify-cairn');
const DRIVER_PATH = join(SKILL_DIR, 'scripts', 'drive-nsh-live.mjs');

describe('verify-cairn native apps/nsh migration (#6495)', () => {
  it('provides drive-nsh-live.mjs with safe argument parsing and no --foreground focus stealing', async () => {
    assert.equal(existsSync(DRIVER_PATH), true, 'drive-nsh-live.mjs must exist');
    const mod = await import(DRIVER_PATH);

    const macDefaults = mod.parseDriveNshArgs([], { platform: 'darwin' });
    assert.equal(macDefaults.target, 'macos');
    assert.equal(macDefaults.scheme, 'light');
    assert.deepEqual(macDefaults.screens, ['coordinator']);
    assert.equal(macDefaults.dryRun, false);

    const linuxDefaults = mod.parseDriveNshArgs([], { platform: 'linux' });
    assert.equal(linuxDefaults.target, 'headless');
    assert.equal(linuxDefaults.scheme, 'light');

    const custom = mod.parseDriveNshArgs([
      '--target=macos',
      '--scheme=dark',
      '--screens=coordinator,settings',
      '--dry-run',
    ]);
    assert.equal(custom.target, 'macos');
    assert.equal(custom.scheme, 'dark');
    assert.deepEqual(custom.screens, ['coordinator', 'settings']);
    assert.equal(custom.dryRun, true);

    assert.throws(() => mod.parseDriveNshArgs(['--foreground']), /foreground/i);
    assert.throws(() => mod.parseDriveNshArgs(['--target=web']), /target/i);
    assert.throws(() => mod.parseDriveNshArgs(['--scheme=sepia']), /scheme/i);
    assert.throws(() => mod.parseDriveNshArgs(['--screens=unknown-screen']), /screen/i);
  });

  it('builds nsh test arguments targeting macos without --foreground or headless on Linux', async () => {
    const mod = await import(DRIVER_PATH);
    const macArgs = mod.buildNshTestArgs({
      testRelPath: 'VerifyCairnLive123.test.tsx',
      target: 'macos',
    });
    assert.deepEqual(macArgs, ['test', 'VerifyCairnLive123.test.tsx', '--target', 'macos']);
    assert.equal(macArgs.includes('--foreground'), false);

    const headlessArgs = mod.buildNshTestArgs({
      testRelPath: 'VerifyCairnLive123.test.tsx',
      target: 'headless',
    });
    assert.deepEqual(headlessArgs, ['test', 'VerifyCairnLive123.test.tsx']);
    assert.equal(headlessArgs.includes('--foreground'), false);
  });

  it('generates a live apps/nsh harness connecting to the isolated backend with testID selectors and Light-mode AppKit screenshots', async () => {
    const mod = await import(DRIVER_PATH);
    const source = mod.buildLiveHarnessSource({
      apiUrl: 'http://127.0.0.1:41234',
      evidenceDir: '/tmp/evidence-out',
      scheme: 'light',
      screens: ['coordinator', 'settings'],
      captureScreenshots: true,
    });

    assert.match(source, /network:\s*"live"/);
    assert.match(source, /cairn\.host\.v1/);
    assert.match(source, /http:\/\/127\.0\.0\.1:41234/);
    assert.match(source, /colorScheme:\s*"light"/);
    assert.match(source, /nav-coordinator/);
    assert.match(source, /composer-input/);
    assert.match(source, /settings-window/);
    assert.match(source, /\.screenshot\(/);
    assert.doesNotMatch(source, /apps\/web|@playwright\/test|vite/i);
    assert.doesNotMatch(source, /modules:/, 'real windows refuse stand-ins');
  });

  it('registers nsh-native in vp-registry.json, documents native AppKit evidence in SKILL.md, and drops stale vite matcher from cleanup.mjs', () => {
    const registry = JSON.parse(readFileSync(join(SKILL_DIR, 'vp-registry.json'), 'utf8'));
    const entry = registry.features?.['nsh-native'];
    assert.ok(entry, 'vp-registry.json must define features.nsh-native');
    assert.equal(entry.recipe, 'features/nsh-native.md');
    assert.equal(entry.cases?.live?.status, 'current');
    assert.equal(
      entry.cases?.live?.script,
      '.claude/skills/verify-cairn/scripts/drive-nsh-live.mjs',
    );
    assert.deepEqual(entry.cases?.live?.needs, ['stack']);
    assert.equal(existsSync(join(SKILL_DIR, 'features', 'nsh-native.md')), true);

    const skillDoc = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    assert.match(skillDoc, /nsh-native/);
    assert.match(skillDoc, /nsh test --target macos/);
    assert.match(skillDoc, /--foreground/);
    assert.match(skillDoc, /Light-mode/i);
    assert.match(skillDoc, /synthetic HTML/i);

    const cleanupSrc = readFileSync(join(SKILL_DIR, 'scripts', 'cleanup.mjs'), 'utf8');
    assert.doesNotMatch(cleanupSrc, /\bvite\b/);
  });

  it('isolates the scratch host with a non-empty token, sandboxed os.homedir, and connected-host URL guard (#6654)', async () => {
    const mod = await import(DRIVER_PATH);
    const source = mod.buildLiveHarnessSource({
      apiUrl: 'http://127.0.0.1:41234/',
      evidenceDir: '/tmp/evidence-out',
      scheme: 'light',
      screens: ['coordinator'],
      captureScreenshots: false,
    });

    const hostMatch = source.match(/"cairn\.host\.v1":\s*("(?:\\.|[^"\\])*")/);
    assert.ok(hostMatch, 'generated harness must seed cairn.host.v1');
    const hostConfig = JSON.parse(JSON.parse(hostMatch[1]));
    assert.equal(hostConfig.url, 'http://127.0.0.1:41234');
    assert.equal(typeof hostConfig.token, 'string');
    assert.ok(hostConfig.token.trim().length > 0, 'scratch host token must be non-empty');

    assert.match(source, /modules:\s*\{\s*os:\s*\{\s*homedir:\s*\(\)\s*=>\s*"\/nobody"\s*\}\s*\}/);
    assert.match(source, /cairn\.cache\.bootstrap/);
    assert.match(source, /expect\([^)]*hostUrl[^)]*\)\.toBe\("http:\/\/127\.0\.0\.1:41234"\)/);
  });

  it('sends a real agent a request in the main window and walks the steps after its reply', async () => {
    const mod = await import(DRIVER_PATH);
    const mac = { platform: 'darwin' };
    const { ask, steps } = mod.parseDriveNshArgs(
      ['--ask=做个小应用', '--steps=wait:task-app-icon, press:text:试用'],
      mac,
    );
    assert.equal(ask, '做个小应用');
    assert.deepEqual(steps, [
      { kind: 'wait', target: 'task-app-icon' },
      { kind: 'press', target: 'text:试用' },
    ]);
    assert.throws(() => mod.parseDriveNshArgs(['--steps=wait:x'], mac), /--ask/);
    assert.throws(() => mod.parseDriveNshArgs(['--ask=x', '--steps=look:x'], mac), /invalid step/);
    assert.throws(() => mod.parseDriveNshArgs(['--ask=x'], { platform: 'linux' }), /headless/);

    const source = mod.buildLiveHarnessSource({
      apiUrl: 'http://127.0.0.1:41234',
      evidenceDir: '/tmp/evidence-out',
      ask,
      steps,
    });
    const places = [
      'app.type("composer-input", "做个小应用")',
      'waitFor("assistant-bubble"',
      'waitFor("task-app-icon"',
      'press("text:试用")',
    ].map((part) => source.indexOf(part));
    assert.ok(
      places.every((at, index) => at > (places[index - 1] ?? 0)),
      places.join(),
    );
  });

  it('runs through the .claude/skills link that vp.mjs drives it by', () => {
    const registry = JSON.parse(readFileSync(join(SKILL_DIR, 'vp-registry.json'), 'utf8'));
    for (const [name, entry] of Object.entries(registry.features['nsh-native'].cases)) {
      const run = spawnSync(process.execPath, [join(ROOT, entry.script), '--foreground'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      assert.notEqual(run.status, 0, `${name} ended without doing anything`);
      assert.match(run.stderr, /--foreground is forbidden/);
    }
  });

  it('cuts and restores the connection the first-run walk uses, on the same address', async () => {
    const { openLine } = await import(join(SKILL_DIR, 'scripts', 'drive-nsh-first-run.mjs'));
    const upstream = createServer((_, response) => response.end('here'));
    await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
    const line = await openLine(upstream.address().port);
    const answer = async () => (await fetch(line.server)).text();
    try {
      assert.equal(await answer(), 'here');
      await line.down();
      await assert.rejects(answer());
      await line.up();
      assert.equal(await answer(), 'here');
    } finally {
      await line.down();
      upstream.closeAllConnections();
      upstream.close();
    }
  });
});
