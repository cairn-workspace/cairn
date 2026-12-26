import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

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
    assert.match(source, /readCachedBootstrap/);
    assert.match(source, /await connected\(app, "http:\/\/127\.0\.0\.1:41234"\)/);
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

describe('verify-cairn real-agent source-build walk (#7283)', () => {
  it('a real-agent stack shares one home like the app and keeps its test accounts between runs', async () => {
    const launch = await import(join(SKILL_DIR, 'scripts', 'launch-options.mjs'));
    const shared = launch.stackHomes('/tmp/run', true);
    assert.equal(shared.daemonHome, shared.homeDir);
    const split = launch.stackHomes('/tmp/run', false);
    assert.notEqual(split.daemonHome, split.homeDir);
    assert.equal(launch.testAccountsDir({}, '/Users/alice'), '/Users/alice/.cairn-verify/accounts');

    const dir = makeTestTempDir('verify-accounts-');
    try {
      const accounts = join(dir, 'kept');
      const run = join(dir, 'run');
      launch.linkTestAccounts(join(run, 'home'), accounts);
      mkdirSync(join(run, 'home', 'accounts', 'codex'), { recursive: true });
      writeFileSync(join(run, 'home', 'accounts', 'state.json'), '{}');
      rmSync(run, { recursive: true, force: true });
      launch.linkTestAccounts(join(run, 'home'), accounts);
      assert.equal(existsSync(join(run, 'home', 'accounts', 'state.json')), true);
      assert.equal(existsSync(join(run, 'home', 'accounts', 'codex')), true);
    } finally {
      releaseTestTempDir(dir);
    }
  });

  it('supports --real-agent / --with-runner / --host-login in launch-options.mjs and wires host home import', async () => {
    const launch = await import(join(SKILL_DIR, 'scripts', 'launch-options.mjs'));
    const defaults = launch.parseLaunchOptions([], {});
    assert.equal(defaults.withRunner, false);
    assert.equal(defaults.hostLogin, false);
    assert.equal(defaults.realAgent, false);

    const realAgent = launch.parseLaunchOptions(['--real-agent'], {});
    assert.equal(realAgent.realAgent, true);
    assert.equal(realAgent.withRunner, true);
    assert.equal(realAgent.hostLogin, true);

    const fromEnv = launch.parseLaunchOptions([], { VERIFY_REAL_AGENT: '1' });
    assert.equal(fromEnv.realAgent, true);
    assert.equal(fromEnv.withRunner, true);
    assert.equal(fromEnv.hostLogin, true);

    const hostEnv = launch.buildDaemonEnv(
      { HOME: '/Users/alice', http_proxy: 'http://proxy:8080', PATH: '/usr/bin' },
      {
        daemonHome: '/tmp/run/daemon-home',
        homeDir: '/tmp/run/home',
        stackId: 'stack-1',
        hostLogin: true,
        hostHome: '/Users/alice',
      },
    );
    assert.equal(hostEnv.CAIRN_AGENT_IMPORT_HOME, '/Users/alice');
    assert.equal(hostEnv.CAIRN_HOME, '/tmp/run/daemon-home');
    assert.equal(hostEnv.http_proxy, undefined);

    const isolatedEnv = launch.buildDaemonEnv(
      { HOME: '/Users/alice', PATH: '/usr/bin' },
      {
        daemonHome: '/tmp/run/daemon-home',
        homeDir: '/tmp/run/home',
        stackId: 'stack-1',
        hostLogin: false,
        hostHome: '/Users/alice',
      },
    );
    assert.equal(isolatedEnv.CAIRN_AGENT_IMPORT_HOME, '/tmp/run/home');

    const held = (state) => ({
      machines: [
        { id: 'other' },
        {
          id: 'm1',
          capabilities: {
            accounts: { claude: { accounts: [{ id: 'a', state, hostLogin: true }] } },
          },
        },
      ],
    });
    assert.equal(launch.hasReadyHostLogin(held('signed-in'), 'm1'), true);
    assert.equal(launch.hasReadyHostLogin(held('signed-in'), 'other'), false);
    assert.equal(launch.hasReadyHostLogin(held('signed-out'), 'm1'), false);
    assert.throws(() => launch.parseLaunchOptions(['--unknown-flag'], {}), /unknown/i);
  });

  it('parses --send, --walk, and --wait-timeout-ms in drive-nsh-live.mjs and generates a real-window message walk harness', async () => {
    const mod = await import(DRIVER_PATH);
    const parsed = mod.parseDriveNshArgs([
      '--target=macos',
      '--send=Check git status and report',
      '--walk=reply,tools,tasks',
      '--wait-timeout-ms=90000',
    ]);
    assert.equal(parsed.send, 'Check git status and report');
    assert.deepEqual(parsed.walk, ['reply', 'tools', 'tasks']);
    assert.equal(parsed.waitTimeoutMs, 90000);

    const defaultWalk = mod.parseDriveNshArgs(['--send=Hello agent']);
    assert.deepEqual(defaultWalk.walk, ['reply', 'tools', 'tasks']);

    assert.throws(() => mod.parseDriveNshArgs(['--send=   ']), /send/i);
    assert.throws(() => mod.parseDriveNshArgs(['--walk=bogus']), /walk/i);
    assert.throws(() => mod.parseDriveNshArgs(['--wait-timeout-ms=50']), /wait-timeout-ms/i);

    const source = mod.buildLiveHarnessSource({
      apiUrl: 'http://127.0.0.1:41234',
      evidenceDir: '/tmp/evidence-out',
      scheme: 'light',
      screens: ['coordinator'],
      captureScreenshots: true,
      send: 'Check git status and report',
      walk: ['reply', 'tools', 'tasks'],
      until: 'text:骰子',
      waitTimeoutMs: 90000,
    });
    assert.match(source, /count\("assistant-bubble"\) > earlier/);
    assert.match(source, /waitFor\("text:骰子"/);
    assert.match(source, /app\.type\("composer-input"/);
    assert.match(source, /app\.press\("composer-send-btn"\)/);
    assert.match(source, /work-tool-row/);
    assert.match(source, /task-group/);
    assert.doesNotMatch(source, /node:/, 'the client bundle has no node modules');
    assert.match(source, /agent-after-reply-light\.png/);
  });

  it('registers agent-walk in vp-registry.json and states in Layer 3 docs that verification runs from source', () => {
    const registry = JSON.parse(readFileSync(join(SKILL_DIR, 'vp-registry.json'), 'utf8'));
    const walkCase = registry.features?.['nsh-native']?.cases?.['agent-walk'];
    assert.ok(walkCase, 'vp-registry.json must register features.nsh-native.cases.agent-walk');
    assert.equal(walkCase.status, 'current');
    assert.equal(walkCase.script, '.claude/skills/verify-cairn/scripts/drive-nsh-live.mjs');
    assert.equal(walkCase.needs.includes('stack'), true);
    assert.equal(walkCase.needs.includes('real-llm'), true);

    const layer3Doc = readFileSync(join(ROOT, 'docs', 'ops', 'verification-3-layer.md'), 'utf8');
    assert.match(layer3Doc, /from source|source build/i);
    assert.match(layer3Doc, /--real-agent/);
    assert.match(layer3Doc, /agent-walk/);
  });
});
