#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const PLAYWRIGHT_HEADLESS_SHELL = 'chromium-headless-shell';
export const PLAYWRIGHT_INSTALL_COMMAND = [
  'pnpm',
  'exec',
  'playwright',
  'install',
  PLAYWRIGHT_HEADLESS_SHELL,
];
const INSTALL_LOCK_TIMEOUT_MS = 30 * 60_000;

export async function resolveChromiumHeadlessShell({ cwd = process.cwd() } = {}) {
  const require = createRequire(resolve(cwd, 'package.json'));
  const playwrightTest = require.resolve('@playwright/test');
  const coreBundle = createRequire(playwrightTest).resolve('playwright-core/lib/coreBundle');
  const { registry: registryModule } = await import(pathToFileURL(coreBundle).href);
  const registry = registryModule.registry;
  const executable = registry.findExecutable(PLAYWRIGHT_HEADLESS_SHELL);
  const executablePath = executable?.executablePath();
  const markerPath = executable?.directory
    ? registryModule.browserDirectoryToMarkerFilePath(executable.directory)
    : undefined;
  if (!executable?.revision || !executablePath || !markerPath) {
    throw new Error(`installed @playwright/test did not describe ${PLAYWRIGHT_HEADLESS_SHELL}`);
  }
  return {
    name: PLAYWRIGHT_HEADLESS_SHELL,
    revision: String(executable.revision),
    executablePath,
    markerPath,
  };
}

export function browserInstallLockPath(
  browser,
  { env = process.env, platform = process.platform } = {},
) {
  const home = env.HOME || homedir();
  const cache =
    platform === 'darwin'
      ? join(home, 'Library', 'Caches')
      : platform === 'linux'
        ? join(env.XDG_CACHE_HOME || join(home, '.cache'))
        : null;
  if (!cache) throw new Error(`unsupported Playwright host platform: ${platform}`);
  const key = createHash('sha256')
    .update(`${platform}\0${browser.executablePath}\0${browser.markerPath}\0${browser.revision}`)
    .digest('hex')
    .slice(0, 20);
  return join(cache, 'cairn-playwright-install', `${browser.name}-${key}.lock`);
}

function browserReady(browser) {
  return existsSync(browser.markerPath) && existsSync(browser.executablePath);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function staleLock(lockPath) {
  let modifiedAt;
  try {
    modifiedAt = statSync(lockPath).mtimeMs;
  } catch {
    return true;
  }
  try {
    const pid = Number(readFileSync(join(lockPath, 'pid'), 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) return !processAlive(pid);
  } catch {}
  return Date.now() - modifiedAt > 5_000;
}

async function acquireLock(lockPath, { pollMs, timeoutMs, sleep }) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockPath);
      try {
        writeFileSync(join(lockPath, 'pid'), String(process.pid), { flag: 'wx' });
      } catch (error) {
        rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (staleLock(lockPath)) {
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) return false;
      await sleep(pollMs);
    }
  }
}

export function installPlaywrightHeadlessShell({ cwd, env }) {
  return spawnSync(PLAYWRIGHT_INSTALL_COMMAND[0], PLAYWRIGHT_INSTALL_COMMAND.slice(1), {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
}

function installError(outcome) {
  if (outcome?.error) return outcome.error;
  if (outcome?.status === 0 || outcome === undefined) return null;
  const error = new Error(
    outcome?.signal
      ? `install terminated by ${outcome.signal}`
      : `install exited ${outcome?.status ?? 'without a status'}`,
  );
  error.code = `PLAYWRIGHT_INSTALL_${outcome?.status ?? outcome?.signal ?? 'FAILED'}`;
  error.output = [outcome?.stdout, outcome?.stderr].filter(Boolean).join('\n');
  return error;
}

function installFailureReason(error) {
  const output = [error.output, error.stderr, error.stdout, error.message]
    .filter(Boolean)
    .join('\n');
  if (
    error.code === 'ENOSPC' ||
    /ENOSPC|no space left on device|disk quota exceeded/i.test(output)
  ) {
    return 'install failed: disk full';
  }
  const match = /^PLAYWRIGHT_INSTALL_(\d+)$/.exec(error.code ?? '');
  const detail = output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  return `install failed (exit ${match?.[1] ?? 'unknown'})${detail ? `: ${detail}` : ''}`;
}

function oneLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function playwrightBrowserFailure({ host, browser, reason }) {
  return `[playwright-browser] host=${oneLine(host)} missing ${browser.name} revision ${browser.revision}; ${oneLine(reason)}. Specs were not run.`;
}

export async function ensureChromiumHeadlessShell({
  browser,
  host = hostname(),
  cwd = process.cwd(),
  env = process.env,
  lockPath = browserInstallLockPath(browser, { env }),
  install = installPlaywrightHeadlessShell,
  sleep = delay,
  pollMs = 250,
  timeoutMs = INSTALL_LOCK_TIMEOUT_MS,
  log = console.log,
} = {}) {
  const fail = (reason) => ({ ok: false, reason, browser });
  const ready = (installed) => {
    log(
      `[playwright-browser] host=${oneLine(host)} ${browser.name} revision ${browser.revision} ${installed ? 'installed' : 'ready'}`,
    );
    return { ok: true, installed, browser };
  };
  if (browserReady(browser)) return ready(false);
  let locked = false;
  try {
    locked = await acquireLock(lockPath, { pollMs, timeoutMs, sleep });
    if (!locked)
      return fail(`timed out waiting for another installer after ${Math.round(timeoutMs / 1000)}s`);
    if (browserReady(browser)) return ready(false);
    const outcome = await install({ cwd, env });
    const error = installError(outcome);
    if (error) return fail(installFailureReason(error));
    if (!browserReady(browser))
      return fail(`install finished without providing revision ${browser.revision}`);
    return ready(true);
  } catch (error) {
    return fail(error.code === 'ENOSPC' ? 'install failed: disk full' : oneLine(error.message));
  } finally {
    if (locked) {
      try {
        rmSync(lockPath, { recursive: true, force: true });
      } catch {}
    }
  }
}

function parseHost(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--host' && argv[index + 1]) return argv[index + 1];
    if (argv[index].startsWith('--host=')) return argv[index].slice('--host='.length);
  }
  return '';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = parseHost(process.argv.slice(2));
  if (!host) {
    console.error('usage: ensure-playwright-browser.mjs --host <name>');
    process.exitCode = 2;
  } else {
    try {
      const browser = await resolveChromiumHeadlessShell();
      const result = await ensureChromiumHeadlessShell({ browser, host });
      if (!result.ok) {
        console.error(playwrightBrowserFailure({ host, browser, reason: result.reason }));
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(
        `[playwright-browser] host=${oneLine(host)} could not resolve ${PLAYWRIGHT_HEADLESS_SHELL}: ${oneLine(error.message)}. Specs were not run.`,
      );
      process.exitCode = 1;
    }
  }
}
