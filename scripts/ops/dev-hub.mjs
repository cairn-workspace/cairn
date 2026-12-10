#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const DEFAULT_WEB_PORT = 5173;
const DEFAULT_SERVER_PORT = 8788;
const DEFAULT_CAIRN_HOME = join(homedir(), '.cairn-dev-hub');
const PROD_CAIRN_HOME = resolve(join(homedir(), '.cairn-server'));

function usage() {
  console.log(`Usage: node scripts/ops/dev-hub.mjs [options]

Options:
  --web-port <port>     Vite web port (default: CAIRN_DEV_WEB_PORT or ${DEFAULT_WEB_PORT})
  --server-port <port>  Backend server port (default: CAIRN_DEV_SERVER_PORT or ${DEFAULT_SERVER_PORT})
  --home <dir>          Isolated CAIRN_HOME (default: CAIRN_HOME or ${DEFAULT_CAIRN_HOME})
  --reset               Wipe CAIRN_HOME before starting
  --with-runner         Also start local foreground runner against the dev-hub server
  -h, --help            Show this help message`);
}

function parsePort(raw, label) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: "${raw}" (expected integer 1..65535)`);
  }
  return port;
}

function parseArgs(argv) {
  const opts = {
    webPort: parsePort(process.env.CAIRN_DEV_WEB_PORT || DEFAULT_WEB_PORT, 'CAIRN_DEV_WEB_PORT'),
    serverPort: parsePort(
      process.env.CAIRN_DEV_SERVER_PORT || DEFAULT_SERVER_PORT,
      'CAIRN_DEV_SERVER_PORT',
    ),
    cairnHome: resolve(process.env.CAIRN_HOME || DEFAULT_CAIRN_HOME),
    reset: false,
    withRunner: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--reset') {
      opts.reset = true;
    } else if (arg === '--with-runner') {
      opts.withRunner = true;
    } else if (arg === '--web-port') {
      opts.webPort = parsePort(argv[++i], '--web-port');
    } else if (arg.startsWith('--web-port=')) {
      opts.webPort = parsePort(arg.slice('--web-port='.length), '--web-port');
    } else if (arg === '--server-port') {
      opts.serverPort = parsePort(argv[++i], '--server-port');
    } else if (arg.startsWith('--server-port=')) {
      opts.serverPort = parsePort(arg.slice('--server-port='.length), '--server-port');
    } else if (arg === '--home') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --home');
      opts.cairnHome = resolve(val);
    } else if (arg.startsWith('--home=')) {
      const val = arg.slice('--home='.length);
      if (!val) throw new Error('Missing value for --home');
      opts.cairnHome = resolve(val);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.webPort === opts.serverPort) {
    throw new Error(`--web-port and --server-port must differ (both ${opts.webPort})`);
  }
  return opts;
}

function checkLsofPort(port) {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch (err) {
    // lsof exits 1 when no matching sockets are found, or ENOENT if unavailable.
    if (err && typeof err === 'object' && 'stdout' in err && typeof err.stdout === 'string') {
      const out = err.stdout.trim();
      if (out) return out;
    }
    return null;
  }
}

function probeTcpBind(port, host) {
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => {
      rejectPromise(err);
    });
    srv.listen(port, host, () => {
      srv.close((closeErr) => {
        if (closeErr) rejectPromise(closeErr);
        else resolvePromise();
      });
    });
  });
}

async function ensurePortAvailable(port, host, label) {
  const lsofOut = checkLsofPort(port);
  if (lsofOut) {
    throw new Error(`${label} port ${port} is already in use:\n${lsofOut}`);
  }
  try {
    await probeTcpBind(port, host);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : 'UNKNOWN';
    throw new Error(`${label} port ${port} (${host}) is not available (${code})`);
  }
}

function waitForPortListening(port, host, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise, rejectPromise) => {
    const attempt = () => {
      const socket = net.createConnection({ port, host });
      socket.once('connect', () => {
        socket.end();
        resolvePromise();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          rejectPromise(new Error(`Timed out waiting for ${host}:${port} to listen`));
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

function safeResetHome(cairnHome) {
  const resolvedHome = resolve(cairnHome);
  const userHome = resolve(homedir());
  if (
    resolvedHome === '/' ||
    resolvedHome === userHome ||
    resolvedHome === PROD_CAIRN_HOME ||
    resolvedHome === REPO_ROOT
  ) {
    throw new Error(`Refusing to --reset protected path: ${resolvedHome}`);
  }
  if (existsSync(resolvedHome)) {
    rmSync(resolvedHome, { recursive: true, force: true });
  }
}

function hasValidMachineJson(machineJsonPath, serverUrl) {
  if (!existsSync(machineJsonPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(machineJsonPath, 'utf8'));
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof parsed.machineId === 'string' &&
      parsed.machineId.length > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.teamId === 'string' &&
      parsed.teamId.length > 0 &&
      parsed.serverUrl === serverUrl
    );
  } catch {
    return false;
  }
}

async function waitForServerHttpReady(serverUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${serverUrl}/api/teams`);
      if (res.ok) return;
    } catch {
      // Server may still be warming up after socket bind.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${serverUrl}/api/teams to respond 200`);
}

async function ensureLocalRunnerEnrolled(cairnHome, serverUrl) {
  const machineJsonPath = join(cairnHome, 'machine.json');
  if (hasValidMachineJson(machineJsonPath, serverUrl)) return;
  await waitForServerHttpReady(serverUrl);
  const startRes = await fetch(`${serverUrl}/api/machine/enroll/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: hostname() }),
  });
  if (!startRes.ok) {
    throw new Error(`enroll/start failed (${startRes.status}): ${await startRes.text()}`);
  }
  const started = await startRes.json();
  const confirmRes = await fetch(`${serverUrl}/api/machine/enroll/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enrollId: started.enrollId }),
  });
  if (!confirmRes.ok) {
    throw new Error(`enroll/confirm failed (${confirmRes.status}): ${await confirmRes.text()}`);
  }
  const confirmed = await confirmRes.json();
  const machine = confirmed.machine ?? confirmed;
  const payload = {
    machineId: machine.machineId,
    token: machine.token,
    teamId: machine.teamId,
    serverUrl: machine.serverUrl ?? serverUrl,
  };
  writeFileSync(machineJsonPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  console.log(`[dev-hub] auto-enrolled local runner (${payload.machineId})`);
}

function killProcessGroup(child, signal) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Ignore already exited child.
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  if (opts.cairnHome === PROD_CAIRN_HOME) {
    throw new Error(`Refusing to run dev-hub against production CAIRN_HOME: ${PROD_CAIRN_HOME}`);
  }

  const tsxBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  const viteBin = join(REPO_ROOT, 'apps', 'web', 'node_modules', '.bin', 'vite');
  if (!existsSync(tsxBin)) {
    throw new Error(`Missing tsx binary at ${tsxBin}; run pnpm install first`);
  }
  if (!existsSync(viteBin)) {
    throw new Error(`Missing vite binary at ${viteBin}; run pnpm install first`);
  }

  await ensurePortAvailable(opts.serverPort, '127.0.0.1', 'Server');
  await ensurePortAvailable(opts.webPort, '0.0.0.0', 'Web');

  if (opts.reset) {
    console.log(`[dev-hub] resetting CAIRN_HOME: ${opts.cairnHome}`);
    safeResetHome(opts.cairnHome);
  }
  mkdirSync(opts.cairnHome, { recursive: true });

  console.log(`[dev-hub] CAIRN_HOME=${opts.cairnHome}`);
  console.log(`[dev-hub] server: http://127.0.0.1:${opts.serverPort} (CAIRN_AUTH=off)`);
  console.log(
    `[dev-hub] web:    http://127.0.0.1:${opts.webPort} / http://${hostname()}:${opts.webPort}`,
  );

  const children = [];
  let shuttingDown = false;
  let forceKillTimer = null;

  const shutdown = (exitCode = 0, reason = '') => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reason) console.error(`[dev-hub] shutting down: ${reason}`);
    for (const child of children) {
      killProcessGroup(child, 'SIGTERM');
    }
    forceKillTimer = setTimeout(() => {
      for (const child of children) {
        killProcessGroup(child, 'SIGKILL');
      }
      process.exit(exitCode);
    }, 5000);
    forceKillTimer.unref?.();

    const checkDone = () => {
      const alive = children.some((c) => c.exitCode === null && c.signalCode === null);
      if (!alive) {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        process.exit(exitCode);
      }
    };
    for (const child of children) {
      child.once('exit', checkDone);
    }
    checkDone();
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  const spawnManaged = (label, cmd, args, cwd, env) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: 'inherit',
      detached: true,
    });
    children.push(child);
    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      shutdown(code ?? 1, `${label} exited (${signal ?? `code ${code}`})`);
    });
    child.on('error', (err) => {
      if (shuttingDown) return;
      shutdown(1, `${label} failed to spawn: ${err.message}`);
    });
    return child;
  };

  const defaultOtelEnvFile = '/home/xmon/.config/cairn/otel.env';
  const otelEnvFile =
    process.env.CAIRN_OTEL_ENV_FILE ||
    (existsSync(defaultOtelEnvFile) ? defaultOtelEnvFile : undefined);

  spawnManaged('server', tsxBin, ['watch', 'apps/server/src/index.ts'], REPO_ROOT, {
    CAIRN_HOME: opts.cairnHome,
    CAIRN_AUTH: 'off',
    HOST: '127.0.0.1',
    PORT: String(opts.serverPort),
    ...(otelEnvFile ? { CAIRN_OTEL_ENV_FILE: otelEnvFile } : {}),
  });

  spawnManaged(
    'web',
    viteBin,
    ['--host', '0.0.0.0', '--port', String(opts.webPort)],
    join(REPO_ROOT, 'apps', 'web'),
    {
      CAIRN_DEV_WEB_PORT: String(opts.webPort),
      CAIRN_DEV_SERVER_PORT: String(opts.serverPort),
    },
  );

  if (opts.withRunner) {
    await waitForPortListening(opts.serverPort, '127.0.0.1');
    if (!shuttingDown) {
      const serverUrl = `http://127.0.0.1:${opts.serverPort}`;
      await ensureLocalRunnerEnrolled(opts.cairnHome, serverUrl);
      console.log(`[dev-hub] starting local runner against ${serverUrl}`);
      spawnManaged(
        'runner',
        tsxBin,
        ['apps/daemon/src/cli.ts', 'start', '-f', '--server', serverUrl],
        REPO_ROOT,
        {
          CAIRN_HOME: opts.cairnHome,
          CAIRN_SERVER: serverUrl,
        },
      );
    }
  }
}

main().catch((err) => {
  console.error(`[dev-hub] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
