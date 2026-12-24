#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APPS = join(ROOT, 'apps');
const HOME = process.env.CAIRN_DEV_HOME ?? join(homedir(), '.cairn-dev');
const SERVER_PORT = 8785;
const HOT_PORT = 8790;
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;
const PIDS = join(HOME, 'dev-app.json');
const USAGE = `Usage: node scripts/dev/nsh-dev.mjs <start|stop|status>

  start    the server and the client of this worktree, both reloading when their source changes
  stop     end both; their data stays in ${HOME}
  status   what runs, from which worktree

Cairn Dev has its own id, sign-in, cache and server, so the released app is never touched.
`;

export function devConfig(released) {
  const { updater: _updater, schemes: _schemes, ...config } = released;
  const inApp = (path) => join('nsh', path);
  return {
    ...config,
    name: `${released.name} Dev`,
    id: `${released.id}.dev`,
    entry: inApp('App.tsx'),
    rust: inApp(released.rust),
    theme: inApp(released.theme),
    icon: Object.fromEntries(Object.entries(released.icon).map(([os, path]) => [os, inApp(path)])),
    resolve: {
      ...released.resolve,
      alias: Object.fromEntries(
        Object.entries(released.resolve.alias).map(([name, path]) => [name, inApp(path)]),
      ),
    },
  };
}

export function serverEnv(env, home) {
  const own = Object.entries(env).filter(([name]) => !name.startsWith('CAIRN_'));
  return {
    ...Object.fromEntries(own),
    CAIRN_HOME: home,
    CAIRN_SIGNAL_URL: 'off',
    CAIRN_WEB_ORIGIN: SERVER_URL,
    HOST: '127.0.0.1',
    PORT: String(SERVER_PORT),
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function running() {
  if (!existsSync(PIDS)) return null;
  const saved = JSON.parse(readFileSync(PIDS, 'utf8'));
  return alive(saved.server) || alive(saved.client) ? saved : null;
}

function launch(name, command, args, options) {
  const log = openSync(join(HOME, `${name}.log`), 'w');
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  return child.pid;
}

async function signedIn(server) {
  const tokenFile = join(HOME, 'token');
  for (let tries = 0; tries < 240; tries++) {
    if (!alive(server)) break;
    if (existsSync(tokenFile)) {
      const token = readFileSync(tokenFile, 'utf8').match(/=(\S+)/)?.[1];
      const reply = await fetch(`${SERVER_URL}/api/user/me`, {
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => null);
      if (reply?.ok) return token;
    }
    await sleep(250);
  }
  throw new Error(`the server did not start; see ${join(HOME, 'server.log')}`);
}

function signClientIn(id, token) {
  const folder = join(homedir(), 'Library/Application Support', id);
  const storage = join(folder, 'storage.json');
  if (existsSync(storage)) return;
  mkdirSync(folder, { recursive: true });
  const host = { id: 'dev', name: 'Cairn Dev', url: SERVER_URL, token, source: 'paired' };
  const entries = { 'cairn.host.v1': JSON.stringify(host), 'cairn.nsh.onboarding.done': '1' };
  writeFileSync(storage, JSON.stringify(entries), { mode: 0o600 });
}

async function start() {
  const already = running();
  if (already) throw new Error(`Cairn Dev already runs from ${already.root}; stop it first`);
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const config = devConfig(JSON.parse(readFileSync(join(APPS, 'nsh/nsh.json'), 'utf8')));
  writeFileSync(join(APPS, 'nsh.json'), `${JSON.stringify(config, null, 2)}\n`);
  const server = launch(
    'server',
    join(APPS, 'server/node_modules/.bin/tsx'),
    ['watch', 'src/index.ts'],
    {
      cwd: join(APPS, 'server'),
      env: serverEnv(process.env, HOME),
    },
  );
  const pids = { root: ROOT, server };
  writeFileSync(PIDS, JSON.stringify(pids));
  signClientIn(config.id, await signedIn(server));
  const path = `${join(homedir(), '.cargo/bin')}:${process.env.PATH}`;
  const client = launch(
    'client',
    'nsh',
    ['run', APPS, '--port', String(HOT_PORT), '--name', config.name, '--window-size', '1440x900'],
    { cwd: ROOT, env: { ...process.env, PATH: path } },
  );
  writeFileSync(PIDS, JSON.stringify({ ...pids, client }));
  console.log(`Cairn Dev is starting from ${ROOT}\nlogs: ${HOME}/server.log ${HOME}/client.log`);
}

function stop() {
  const saved = running();
  if (!saved) return console.log('Cairn Dev is not running');
  for (const pid of [saved.client, saved.server])
    if (pid && alive(pid)) process.kill(-pid, 'SIGTERM');
  rmSync(PIDS);
  console.log('Cairn Dev stopped');
}

function status() {
  const saved = running();
  if (!saved) return console.log('Cairn Dev is not running');
  const head = spawnSync('git', ['-C', saved.root, 'log', '-1', '--format=%h %s'], {
    encoding: 'utf8',
  });
  const state = (pid) => (pid && alive(pid) ? 'running' : 'stopped');
  console.log(
    `${saved.root}\n${head.stdout.trim()}\nserver ${state(saved.server)} · client ${state(saved.client)}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const run = { start, stop, status }[process.argv[2]];
  if (!run) {
    console.log(USAGE);
    process.exit(process.argv[2] ? 2 : 0);
  }
  try {
    await run();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
