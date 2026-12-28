import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchOwnedDetached } from '../testing/owned-process.mjs';

export const NSH_DEV_APP_ID = 'dev.cairn.nsh.dev';
export const NSH_DEV_APP_NAME = 'Cairn Dev';
export const NSH_DEV_DEFAULT_PORT = 8791;

const RELEASE_APP_ID = 'dev.cairn.nsh';
const RELEASE_PORT = 8785;

export function resolveNshDevConfig({
  homeDir = homedir(),
  repoRoot = process.cwd(),
  port = NSH_DEV_DEFAULT_PORT,
} = {}) {
  const devHome = join(homeDir, '.cairn-dev');
  const serverUrl = `http://127.0.0.1:${port}`;
  const pidFile = join(devHome, 'nsh-dev.pids.json');
  return {
    appId: NSH_DEV_APP_ID,
    appName: NSH_DEV_APP_NAME,
    port,
    devHome,
    repoRoot,
    serverUrl,
    pidFile,
    manifestPatch: {
      id: NSH_DEV_APP_ID,
      name: NSH_DEV_APP_NAME,
    },
    serverEnv: {
      CAIRN_HOME: devHome,
      PORT: String(port),
      CAIRN_DEV_APP_ID: NSH_DEV_APP_ID,
    },
    clientEnv: {
      CAIRN_HOME: devHome,
      CAIRN_SERVER_URL: serverUrl,
      NSH_APP_ID: NSH_DEV_APP_ID,
      NSH_APP_NAME: NSH_DEV_APP_NAME,
      NSH_HOT_RELOAD: '1',
    },
  };
}

export function assertIsolatedFromRelease(config, homeDir = homedir()) {
  const releaseHome = resolve(homeDir, '.cairn');
  if (resolve(config.devHome) === releaseHome) {
    throw new Error('Refusing to start Cairn Dev inside released ~/.cairn data directory');
  }
  if (config.appId === RELEASE_APP_ID) {
    throw new Error('Refusing to share released app id dev.cairn.nsh');
  }
  if (config.port === RELEASE_PORT) {
    throw new Error('Refusing to bind released server port 8785');
  }
}

export function writeDevPidState(pidFile, state) {
  mkdirSync(dirname(pidFile), { recursive: true });
  writeFileSync(pidFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function readDevPidState(pidFile) {
  if (!existsSync(pidFile)) return null;
  try {
    return JSON.parse(readFileSync(pidFile, 'utf8'));
  } catch {
    return null;
  }
}

export function stopDevProcesses(pidFile, killFn = (pid, sig) => process.kill(pid, sig)) {
  const state = readDevPidState(pidFile);
  if (!state) return { stopped: false, reason: 'not_running' };
  for (const pid of [state.clientPid, state.serverPid]) {
    if (typeof pid !== 'number' || pid <= 0) continue;
    try {
      killFn(pid, 'SIGTERM');
    } catch {}
  }
  rmSync(pidFile, { force: true });
  return { stopped: true, state };
}

function runCli(argv) {
  const cmd = argv[0] ?? 'status';
  const dryRun = argv.includes('--dry-run');
  const config = resolveNshDevConfig();
  assertIsolatedFromRelease(config);

  if (cmd === 'status') {
    const state = readDevPidState(config.pidFile);
    console.log(JSON.stringify({ running: state !== null, config, state }, null, 2));
    return;
  }

  if (cmd === 'stop') {
    const result = stopDevProcesses(config.pidFile);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === 'start') {
    if (dryRun) {
      console.log(JSON.stringify({ dryRun: true, config }, null, 2));
      return;
    }
    mkdirSync(config.devHome, { recursive: true });
    const server = launchOwnedDetached('pnpm', ['--filter', '@cairn/server', 'dev'], {
      cwd: config.repoRoot,
      env: { ...process.env, ...config.serverEnv },
      stdio: 'inherit',
      name: 'nsh-dev-server',
    });
    const client = launchOwnedDetached('nsh', ['dev'], {
      cwd: join(config.repoRoot, 'apps/nsh'),
      env: { ...process.env, ...config.clientEnv },
      stdio: 'inherit',
      name: 'nsh-dev-client',
    });
    writeDevPidState(config.pidFile, {
      serverPid: server.pid ?? null,
      clientPid: client.pid ?? null,
      port: config.port,
      startedAt: new Date().toISOString(),
    });
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Use start, stop, or status.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
