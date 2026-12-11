// A real apps/server on a free loopback port with a scratch CAIRN_HOME, serving a built web
// dist: the server state a screen needs (fresh install, token gate, seeded rows) is real.
// Same process-group handling as apps/web/e2e/live-server.ts.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const SERVER_DIR = join(REPO, 'apps/server');
const TETHER = new URL('../../../../apps/web/e2e/live-server-tether.mjs', import.meta.url).href;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

// A local non-loopback address (docker bridge first), so the page origin is one a phone could
// reach: pairing refuses to show a QR on a loopback origin. A non-loopback bind needs a token.
function lanAddress() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, rows]) =>
    (rows ?? []).filter((r) => r.family === 'IPv4' && !r.internal).map((r) => ({ name, ...r })),
  );
  const pick = all.find((r) => /^(docker|br-)/.test(r.name)) ?? all[0];
  if (pick === undefined) throw new Error('no non-loopback IPv4 address for a lan server');
  return pick.address;
}

export async function bootServer({ dist, token = null, env = {}, lan = false }) {
  const host = lan ? lanAddress() : '127.0.0.1';
  // `work` sits beside CAIRN_HOME: the server refuses project folders inside its own home.
  const root = mkdtempSync(join(tmpdir(), 'cairn-inventory-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home);
  mkdirSync(work);
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', TETHER, 'src/index.ts'], {
    cwd: SERVER_DIR,
    detached: true,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: host,
      LOG_LEVEL: 'warn',
      CAIRN_HOME: home,
      CAIRN_WEB_DIR: dist,
      CAIRN_TOKEN: token ?? '',
      CAIRN_AUTH: token === null ? 'off' : '',
      ...env,
    },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  const pgid = child.pid;
  let disposal;
  const dispose = () => {
    disposal ??= (async () => {
      for (const [signal, graceMs] of [
        ['SIGTERM', 5_000],
        ['SIGKILL', 2_000],
      ]) {
        if (!signalGroup(pgid, signal)) break;
        const deadline = Date.now() + graceMs;
        while (Date.now() < deadline && signalGroup(pgid, 0)) await sleep(50);
      }
      rmSync(root, { recursive: true, force: true });
    })();
    return disposal;
  };
  const base = `http://${host}:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/teams`, { signal: AbortSignal.timeout(2_000) });
      if (res.status === 200 || (token !== null && res.status === 401)) break;
    } catch {}
    if (child.exitCode !== null || Date.now() > deadline) {
      await dispose();
      throw new Error(`server not ready on ${base} (exit ${child.exitCode})`);
    }
    await sleep(250);
  }
  const headers = token === null ? {} : { authorization: `Bearer ${token}` };
  const api = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    return text === '' ? null : JSON.parse(text);
  };
  return { base, home, work, api, dispose };
}
