#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, _electron as electron } from '@playwright/test';
import { mainWindow } from './main-window.mjs';

const PACKAGED_MODES = ['local-server', 'remote-server'];
const VALID_MODES = [...PACKAGED_MODES, 'browser'];

export function parsePackagedJourneyArgs(argv, cwd = process.cwd()) {
  const positionals = [];
  let selectedMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      const value = argv[i + 1];
      if (!value || !VALID_MODES.includes(value)) {
        throw new Error(`unknown packaged journey mode: ${value ?? 'missing'}`);
      }
      selectedMode = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (!VALID_MODES.includes(value)) {
        throw new Error(`unknown packaged journey mode: ${value}`);
      }
      selectedMode = value;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  const [appPath, evidenceRoot = join(cwd, 'release', 'packaged-journeys')] = positionals;
  if (appPath === undefined) {
    throw new Error(
      'usage: node scripts/release/packaged-journey.mjs <Cairn.app | web dist for --mode browser> [evidence-dir] [--mode <local-server|remote-server|browser>]',
    );
  }
  return {
    appPath,
    evidenceRoot,
    modes: selectedMode === null ? [...PACKAGED_MODES] : [selectedMode],
  };
}

const REMOTE_PASSWORD = 'packaged-journey-password';
const REPO_ROOT = resolve(import.meta.dirname, '../..');

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolvePort(address.port));
    });
  });
}

async function waitForRemote(url, child, logPath) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`remote server exited ${child.exitCode}; log ${logPath}`);
    try {
      const response = await fetch(`${url}/api/remote/descriptor`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`remote server did not answer ${url}/api/remote/descriptor; log ${logPath}`);
}

export function packagedAppVersion(appRoot) {
  const plist = readFileSync(join(appRoot, 'Contents', 'Info.plist'), 'utf8');
  const match = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
  assert.ok(match, `${appRoot} has no CFBundleShortVersionString`);
  return match[1].trim();
}

async function startRemoteServer(evidenceDir, webDir, version) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-journey-server-'));
  const token = randomBytes(32).toString('hex');
  const port = await freePort();
  const logPath = join(evidenceDir, 'remote-server.log');
  const out = createWriteStream(logPath);
  const child = spawn('pnpm', ['exec', 'tsx', 'apps/server/src/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CAIRN_HOME: home,
      CAIRN_TOKEN: token,
      CAIRN_REQUIRE_TOKEN: '1',
      CAIRN_DISABLE_EXTERNAL_CONNECTORS: '1',
      CAIRN_WEB_DIR: webDir,
      ...(version === null ? {} : { CAIRN_SERVER_VERSION: version }),
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  const url = `http://127.0.0.1:${port}`;
  await waitForRemote(url, child, logPath);
  const set = await fetch(`${url}/api/remote/sign-in-password`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ password: REMOTE_PASSWORD }),
  });
  assert.equal(set.status, 204, 'the remote server did not accept a sign-in password');
  return { child, url };
}

function seedRemoteConnection(userData, url) {
  writeFileSync(
    join(userData, 'connections.json'),
    `${JSON.stringify(
      {
        activeId: 'packaged-remote',
        items: [{ id: 'packaged-remote', name: 'packaged remote', url }],
      },
      null,
      2,
    )}\n`,
  );
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await new Promise((done) => {
    const timer = setTimeout(done, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
  });
}

async function withDeadline(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function copyServerLogs(userData, evidenceDir) {
  if (userData === null) return [];
  const logsDir = join(userData, 'logs');
  if (!existsSync(logsDir)) return [];
  const copied = [];
  for (const name of readdirSync(logsDir)) {
    if (!name.includes('.log')) continue;
    copyFileSync(join(logsDir, name), join(evidenceDir, name));
    copied.push(name);
  }
  return copied;
}

async function captureFailure(window, evidenceDir, mode, logs, userData) {
  await window.screenshot({ path: join(evidenceDir, `${mode}-failure.png`) }).catch(() => {});
  const state = await window
    .evaluate(() => ({
      url: location.href,
      title: document.title,
      text: document.body.innerText.slice(0, 4000),
      testIds: [...document.querySelectorAll('[data-testid]')]
        .map((node) => node.getAttribute('data-testid'))
        .slice(0, 120),
    }))
    .catch((error) => ({ error: String(error) }));
  writeFileSync(
    join(evidenceDir, `${mode}-failure.json`),
    `${JSON.stringify({ state, logs }, null, 2)}\n`,
  );
  copyServerLogs(userData, evidenceDir);
}

async function signInToRemote(window) {
  await window.getByTestId('password-input').fill(REMOTE_PASSWORD);
  await window.getByTestId('password-submit').click();
  await window.getByTestId('password-input').waitFor({ state: 'detached', timeout: 30_000 });
  await window
    .locator('[data-testid="home-c"], [data-testid="first-run-setup"]')
    .first()
    .waitFor({ timeout: 30_000 });
}

function disposableCopy(appRoot) {
  const copy = join(mkdtempSync(join(tmpdir(), 'cairn-journey-app-')), 'Cairn.app');
  execFileSync('/usr/bin/ditto', [appRoot, copy]);
  return realpathSync(copy);
}

function recordLogs(window) {
  const logs = [];
  window.on('console', (message) => logs.push(`[${message.type()}] ${message.text()}`));
  window.on('pageerror', (error) => logs.push(`[pageerror] ${error.message}`));
  return logs;
}

async function openBrowser(url) {
  const app = await chromium.launch();
  const window = await app.newPage();
  const logs = recordLogs(window);
  await window.goto(url);
  return { app, window, logs };
}

async function launch(userData, appRoot) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-journey-home-'));
  const env = { ...process.env, HOME: home, CAIRN_SMOKE_ISOLATED_SESSION: '1' };
  delete env.CAIRN_HOME;
  const app = await electron.launch({
    executablePath: join(disposableCopy(appRoot), 'Contents', 'MacOS', 'Cairn'),
    args: [`--user-data-dir=${userData}`],
    timeout: 120_000,
    env,
  });
  const window = await mainWindow(app, 120_000);
  const logs = recordLogs(window);
  await window.waitForLoadState('load');
  return { app, window, logs };
}

async function close(app) {
  const closed = await withDeadline(
    app
      .close()
      .then(() => 'closed')
      .catch(() => 'closed'),
    10_000,
  );
  if (closed !== 'closed') {
    try {
      const child = app.process();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } catch {}
  }
}

async function main(argv) {
  let options;
  try {
    options = parsePackagedJourneyArgs(argv);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const { appPath, evidenceRoot, modes } = options;
  const { journeys } = JSON.parse(
    readFileSync(join(REPO_ROOT, '.agents/skills/verify-cairn/packaged-journeys.json'), 'utf8'),
  );
  const appRoot = existsSync(appPath) ? realpathSync(resolve(appPath)) : resolve(appPath);
  if (appRoot.startsWith('/Applications/')) {
    console.error(`refusing to run packaged journeys against an installed app: ${appRoot}`);
    process.exit(2);
  }
  mkdirSync(evidenceRoot, { recursive: true });

  for (const mode of modes) {
    for (const [id, journey] of Object.entries(journeys)) {
      if (!journey.modes.includes(mode)) continue;
      const { default: walk } = await import(`../journeys/${id}.mjs`);
      const evidenceDir = join(evidenceRoot, mode, id);
      mkdirSync(evidenceDir, { recursive: true });
      const remote =
        mode === 'local-server'
          ? null
          : await startRemoteServer(
              evidenceDir,
              mode === 'browser'
                ? appRoot
                : join(appRoot, 'Contents', 'Resources', 'server', 'web'),
              mode === 'browser' ? null : packagedAppVersion(appRoot),
            );
      let running;
      let userData = null;
      if (mode === 'browser') {
        running = await openBrowser(remote.url);
      } else {
        userData = mkdtempSync(join(tmpdir(), `cairn-packaged-${mode}-`));
        if (remote !== null) seedRemoteConnection(userData, remote.url);
        running = await launch(userData, appRoot);
      }
      try {
        const { origin } = new URL(running.window.url());
        if (remote !== null) {
          assert.equal(origin, remote.url, 'the app did not connect to the remote server');
          await signInToRemote(running.window);
        }
        await walk({ window: running.window, mode, evidenceDir });
        console.log(`[packaged-journey] ${id} passed in ${mode} against ${origin}`);
      } catch (error) {
        await captureFailure(running.window, evidenceDir, mode, running.logs, userData);
        throw error;
      } finally {
        await close(running.app);
        if (remote !== null) await stopServer(remote.child);
      }
    }
  }

  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
