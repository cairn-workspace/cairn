#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireSlot,
  LIVE_STACK_POOL,
  leaseEnv,
} from '../../../../scripts/testing/heavy-slots.mjs';
import { spawnOwned } from '../../../../scripts/testing/owned-process.mjs';
import { reapRecordedStackHcTerminals } from './hc-terminal-reaper.mjs';
import {
  buildDaemonEnv,
  hasReadyHostLogin,
  linkTestAccounts,
  parseLaunchOptions,
  stackHomes,
  testAccountsDir,
} from './launch-options.mjs';
import {
  allocateStackPort,
  callerRoot,
  physicalPath,
  refusePortPin,
  runDirOf,
  STACK_ID_ENV,
} from './stack-record.mjs';

const SCRIPT_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
let CALLER;
try {
  refusePortPin(process.env);
  CALLER = callerRoot(SCRIPT_ROOT, process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const ROOT = CALLER.root;
const WORKTREE = CALLER.worktree;
const RUN_DIR = runDirOf(ROOT, process.env);
let LAUNCH_OPTS;
try {
  LAUNCH_OPTS = parseLaunchOptions(process.argv.slice(2), process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const WITH_RUNNER = LAUNCH_OPTS.withRunner;
const HOST_LOGIN = LAUNCH_OPTS.hostLogin;
const REAL_AGENT = LAUNCH_OPTS.realAgent;
const { homeDir: HOME_DIR, daemonHome: DAEMON_HOME } = stackHomes(RUN_DIR, REAL_AGENT);
const SKILLS_DIR = join(HOME_DIR, 'skills');
const REAL_AGENT_ROUTE = { provider: 'claude-code', modelId: 'claude-sonnet-5-6' };
const rawIdleMs = Number(process.env.VERIFY_IDLE_TIMEOUT_MS ?? '300000');
const IDLE_TIMEOUT_MS = Number.isFinite(rawIdleMs) && rawIdleMs >= 0 ? rawIdleMs : 300_000;
const rawMaxAgeMs = Number(process.env.VERIFY_MAX_AGE_MS ?? (REAL_AGENT ? '3600000' : '900000'));
const MAX_AGE_MS = Number.isFinite(rawMaxAgeMs) && rawMaxAgeMs >= 0 ? rawMaxAgeMs : 900_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function portFree(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(600) });
    return false;
  } catch (err) {
    return err?.cause?.code === 'ECONNREFUSED';
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRunDirLock(lockFile) {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockFile, `${process.pid}\n`, { flag: 'wx' });
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let ownerPid = null;
      try {
        const parsed = Number(readFileSync(lockFile, 'utf8').trim());
        if (Number.isInteger(parsed) && parsed > 0) ownerPid = parsed;
      } catch {}
      if (ownerPid !== null && pidAlive(ownerPid)) {
        console.error(`another launch already holds ${lockFile} (pid ${ownerPid})`);
        return false;
      }
      rmSync(lockFile, { force: true });
    }
  }
  return false;
}

async function main() {
  const runLockFile = `${RUN_DIR}.lock`;
  if (!acquireRunDirLock(runLockFile)) process.exit(1);
  let runLockOwned = true;
  const releaseRunLock = () => {
    if (!runLockOwned) return;
    runLockOwned = false;
    rmSync(runLockFile, { force: true });
  };
  process.once('exit', releaseRunLock);

  const portsFile = join(RUN_DIR, 'ports.json');
  if (existsSync(portsFile)) {
    try {
      const prev = JSON.parse(readFileSync(portsFile, 'utf8'));
      if (typeof prev.worktree === 'string' && physicalPath(prev.worktree) !== WORKTREE) {
        console.error(
          `${portsFile} belongs to worktree ${prev.worktree}, not ${WORKTREE}; refusing to replace another lane's record`,
        );
        process.exit(1);
      }
      const live = [prev.supervisorPid, prev.serverPid].find(
        (pid) => pid != null && groupAlive(pid),
      );
      if (live !== undefined) {
        console.error(`a stack is already running (pid ${live}, ports.json in ${RUN_DIR})`);
        console.error('先 node scripts/cleanup.mjs 回收,或 doctor.mjs 体检');
        process.exit(1);
      }
    } catch {}
  }

  const lease = await acquireSlot({ pool: LIVE_STACK_POOL });
  if (lease !== null) Object.assign(process.env, leaseEnv(lease));
  const stackId = randomUUID();
  let teamId;
  let SERVER_PORT;
  try {
    SERVER_PORT = await allocateStackPort();
  } catch (err) {
    console.error(`could not allocate a free verify-stack port: ${err?.message ?? err}`);
    process.exit(1);
  }

  if (!(await portFree(SERVER_PORT))) {
    console.error(
      `the OS offered port ${SERVER_PORT} but it was taken before the server bound it; rerun launch`,
    );
    process.exit(1);
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
  mkdirSync(HOME_DIR, { recursive: true });
  if (REAL_AGENT) linkTestAccounts(HOME_DIR, testAccountsDir(process.env));
  mkdirSync(SKILLS_DIR, { recursive: true });

  const serverLog = openSync(join(RUN_DIR, 'server.log'), 'a');
  const server = spawnOwned('pnpm', ['exec', 'tsx', 'src/index.ts'], {
    name: 'verify-server',
    cwd: join(ROOT, 'apps', 'server'),
    env: {
      ...process.env,
      PORT: String(SERVER_PORT),
      CAIRN_HOME: HOME_DIR,
      CAIRN_SKILLS_DIR: SKILLS_DIR,
      CAIRN_AUTH: 'off',
      CAIRN_WEB_ORIGIN: `http://127.0.0.1:${SERVER_PORT}`,
      PI_CODING_AGENT_DIR: join(HOME_DIR, 'homes', 'pi'),
      [STACK_ID_ENV]: stackId,
    },
    stdio: ['ignore', serverLog, serverLog],
  });
  writeFileSync(join(RUN_DIR, 'server.pid'), `${server.child.pid}\n`);

  let daemon = null;
  let daemonInfo = null;
  const stopStack = () => Promise.all([daemon?.stop(), server.stop()]);
  let earlyExit = null;
  void server.exited.then(() => {
    if (earlyExit === null) earlyExit = 'server';
  });
  let stopping = false;
  const shutdown = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    try {
      const hcReap = await reapRecordedStackHcTerminals({
        record: { stackId, teamId, serverPort: SERVER_PORT },
        runDir: RUN_DIR,
      });
      console.log(
        `hc terminals: reaped ${hcReap.reaped}/${hcReap.owned.length}, still live ${hcReap.stillLive.length}, skipped ${hcReap.skipped.length}`,
      );
    } catch (err) {
      console.error(`hc terminals: reap skipped (${String(err?.message ?? err).split('\\n')[0]})`);
    }
    await stopStack();
    rmSync(portsFile, { force: true });
    releaseRunLock();
    process.exit(exitCode);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => {
      void shutdown(0);
    });

  const tailOf = (name, lines = 30) => {
    const p = join(RUN_DIR, name);
    if (!existsSync(p)) return '(无输出)';
    return readFileSync(p, 'utf8').trim().split('\n').slice(-lines).join('\n');
  };

  const bail = async (msg) => {
    console.error(msg);
    console.error(`--- server.log 尾 ---\n${tailOf('server.log')}`);
    if (WITH_RUNNER) {
      console.error(`--- daemon.log 尾 ---\n${tailOf('daemon.log')}`);
      const runnerLog = join(relative(RUN_DIR, DAEMON_HOME), 'daemon.log');
      console.error(`--- ${runnerLog} 尾 ---\n${tailOf(runnerLog)}`);
    }
    await shutdown(1);
  };

  const waitReady = async (url, label, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (earlyExit !== null) await bail(`${earlyExit} exited before ready`);
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch {}
      if (earlyExit !== null) await bail(`${earlyExit} exited before ready`);
      if (Date.now() > deadline) await bail(`${label} 未就绪:${url}`);
      await sleep(300);
    }
  };

  const waitForTeamId = async (apiBase, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (earlyExit !== null) await bail(`${earlyExit} exited before ready`);
      try {
        const res = await fetch(`${apiBase}/api/teams`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const teams = await res.json();
          const id = Array.isArray(teams) ? teams[0]?.id : undefined;
          if (typeof id === 'string' && id !== '') return id;
        }
      } catch {}
      if (earlyExit !== null) await bail(`${earlyExit} exited before ready`);
      if (Date.now() > deadline) await bail(`server 未返回 team id:${apiBase}/api/teams`);
      await sleep(300);
    }
  };

  const apiBase = `http://127.0.0.1:${SERVER_PORT}`;
  await waitReady(`${apiBase}/api/user/me`, 'server', 90_000);
  teamId = await waitForTeamId(apiBase, 30_000);

  let hostLoginReady = false;
  if (WITH_RUNNER) {
    const { enrollVerifyMachine, writeDaemonMachineJson } = await import('./enroll-machine.mjs');
    const machineName = REAL_AGENT ? hostname() : `verify-mac-${stackId.slice(0, 8)}`;
    const enrolled = await enrollVerifyMachine(apiBase, {
      teamId,
      name: machineName,
    });
    writeDaemonMachineJson(DAEMON_HOME, {
      machineId: enrolled.machineId,
      token: enrolled.token,
      teamId,
      serverUrl: apiBase,
    });
    const daemonLog = openSync(join(RUN_DIR, 'daemon.log'), 'a');
    const daemonEnv = buildDaemonEnv(process.env, {
      daemonHome: DAEMON_HOME,
      homeDir: HOME_DIR,
      stackId,
      hostLogin: HOST_LOGIN,
      hostHome: homedir(),
      stackIdEnv: STACK_ID_ENV,
    });
    daemon = spawnOwned(
      'pnpm',
      [
        'exec',
        'tsx',
        'src/cli.ts',
        'start',
        '--foreground',
        '--server',
        apiBase,
        '--team',
        teamId,
        '--name',
        machineName,
      ],
      {
        name: 'verify-daemon',
        cwd: join(ROOT, 'apps', 'daemon'),
        env: daemonEnv,
        stdio: ['ignore', daemonLog, daemonLog],
      },
    );
    writeFileSync(join(RUN_DIR, 'daemon.pid'), `${daemon.child.pid}\n`);
    void daemon.exited.then(() => {
      if (earlyExit === null) earlyExit = 'daemon';
    });

    const enrollDeadline = Date.now() + 75_000;
    let connected = null;
    while (Date.now() < enrollDeadline) {
      if (earlyExit !== null) await bail(`${earlyExit} exited before real-mac-runner connected`);
      let enrolledId = null;
      const machineJsonPath = join(DAEMON_HOME, 'machine.json');
      if (existsSync(machineJsonPath)) {
        try {
          enrolledId = JSON.parse(readFileSync(machineJsonPath, 'utf8'))?.machineId ?? null;
        } catch {}
      }
      try {
        const res = await fetch(`${apiBase}/api/teams/${teamId}/chief/diagnostics`, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          const diag = await res.json();
          const machines = diag?.machines;
          const hit = Array.isArray(machines)
            ? machines.find(
                (m) =>
                  m.online === true &&
                  m.hubConnected === true &&
                  (enrolledId == null || m.id === enrolledId),
              )
            : null;
          if (hit) {
            connected = hit;
            break;
          }
        }
      } catch {}
      await sleep(300);
    }
    if (!connected)
      await bail(`runner ${machineName} did not reach online+hubConnected within 75s`);
    if (REAL_AGENT) {
      const send = async (method, path, body) => {
        const res = await fetch(`${apiBase}/api/teams/${teamId}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) await bail(`${method} ${path} answered ${res.status}`);
      };
      await send('POST', `/machines/${connected.id}/accounts/claude/login`, { mode: 'import' });
      await send('PATCH', '/routing-rules/coordinator', REAL_AGENT_ROUTE);
      await send('POST', '/projects', { name: 'Verify' });
    }
    if (HOST_LOGIN) {
      const loginDeadline = Date.now() + 30_000;
      while (Date.now() < loginDeadline) {
        if (earlyExit !== null) await bail(`${earlyExit} exited while waiting for host login`);
        try {
          const res = await fetch(`${apiBase}/api/bootstrap`, {
            signal: AbortSignal.timeout(2000),
          });
          if (res.ok && hasReadyHostLogin(await res.json(), connected.id)) {
            hostLoginReady = true;
            break;
          }
        } catch {}
        await sleep(500);
      }
      if (!hostLoginReady) {
        await bail('--host-login requested, but no signed-in host login appeared within 30s');
      }
    }
    daemonInfo = {
      daemonHome: DAEMON_HOME,
      daemonPid: daemon.child.pid,
      machineId: connected.id,
      machineName: connected.name,
    };
  }

  writeFileSync(
    join(RUN_DIR, 'ports.json'),
    JSON.stringify(
      {
        stackId,
        teamId,
        worktree: WORKTREE,
        root: ROOT,
        runDir: RUN_DIR,
        serverPort: SERVER_PORT,
        homeDir: HOME_DIR,
        skillsDir: SKILLS_DIR,
        supervisorPid: process.pid,
        serverPid: server.child.pid,
        realAgent: REAL_AGENT,
        hostLogin: HOST_LOGIN,
        ...(HOST_LOGIN ? { hostLoginReady } : {}),
        ...(daemonInfo ?? {}),
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );

  console.log('verify stack ready');
  console.log(`  worktree       ${ROOT}`);
  console.log(`  api(server)     http://127.0.0.1:${SERVER_PORT}`);
  console.log(`  stack id       ${stackId}`);
  console.log(`  CAIRN_HOME     ${HOME_DIR}(全新库,seed 用户 Owner)`);
  console.log(`  技能目录        ${SKILLS_DIR}(scratch,空集起步;放技能见 features/skills-page.md)`);
  console.log(`  运行态          ${RUN_DIR}`);
  console.log(
    `  supervisor     pid ${process.pid}: the stack lives exactly as long as this process and its parent chain`,
  );
  console.log('next: vp.mjs doctor, then vp.mjs drive <feature> [case]; stop with vp.mjs cleanup');
  console.log(
    `  lifetime       idle ${IDLE_TIMEOUT_MS / 60_000} min, max ${MAX_AGE_MS / 60_000} min (VERIFY_IDLE_TIMEOUT_MS, VERIFY_MAX_AGE_MS; 0 disables)`,
  );

  if (MAX_AGE_MS > 0) {
    const maxAge = setTimeout(() => {
      console.error(
        `栈已活 ${Math.round(MAX_AGE_MS / 60_000)} 分钟，到 VERIFY_MAX_AGE_MS 上限，自动停栈把 live-stack slot 让出来（仍在用就重开一次）`,
      );
      void shutdown();
    }, MAX_AGE_MS);
    maxAge.unref();
  }

  if (IDLE_TIMEOUT_MS > 0) {
    let lastActive = Date.now();
    const watcher = setInterval(() => {
      const probe = spawnSync('lsof', ['-nP', `-iTCP:${SERVER_PORT}`], { encoding: 'utf8' });
      const busy =
        probe.error !== undefined ||
        (probe.stdout ?? '').split('\n').some((line) => line.includes('->'));
      if (busy) {
        lastActive = Date.now();
        return;
      }
      if (Date.now() - lastActive < IDLE_TIMEOUT_MS) return;
      console.error(
        `${Math.round(IDLE_TIMEOUT_MS / 60_000)} 分钟无连接,自动停栈(VERIFY_IDLE_TIMEOUT_MS)`,
      );
      void shutdown();
    }, 15_000);
    watcher.unref();
  }

  const ended = await Promise.race([
    server.exited.then(() => 'server'),
    ...(daemon ? [daemon.exited.then(() => 'daemon')] : []),
  ]);
  if (stopping) return;
  console.error(`${ended} exited; stopping the whole stack`);
  await shutdown(1);
}

await main();
