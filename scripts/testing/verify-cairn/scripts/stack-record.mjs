#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

export const STACK_ID_ENV = 'CAIRN_VERIFY_STACK_ID';

const PORT_ENV = ['VERIFY_PORT'];

export function physicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function worktreeRoot(dir) {
  try {
    return physicalPath(
      execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
  } catch {
    return physicalPath(dir);
  }
}

export function refusePortPin(env = process.env) {
  for (const key of PORT_ENV) {
    if (env[key] === undefined || env[key] === '') continue;
    throw new Error(
      `${key}=${env[key]} is no longer read: every verify stack asks the OS for a free port at launch and records it in <worktree>/.claude/verify-run/ports.json. ` +
        `Unset ${key} and run vp.mjs launch in this worktree; never pin a port that may belong to another lane.`,
    );
  }
}

export function callerRoot(scriptRoot, env = process.env) {
  const script = physicalPath(scriptRoot);
  const declared = env.VERIFY_REPO_ROOT ? physicalPath(env.VERIFY_REPO_ROOT) : script;
  if (declared !== script) {
    throw new Error(
      `VERIFY_REPO_ROOT=${declared} points at another checkout, but this script lives in ${script}. ` +
        `A verify stack belongs to the worktree whose scripts drive it: run ${join(script, 'scripts/testing/verify-cairn/scripts/vp.mjs')} from ${script}, or point VERIFY_REPO_ROOT at that same worktree.`,
    );
  }
  return { root: declared, worktree: worktreeRoot(declared) };
}

export function runDirOf(root, env = process.env) {
  return env.VERIFY_RUN_DIR ? resolve(env.VERIFY_RUN_DIR) : join(root, '.claude', 'verify-run');
}

function recordPathOf(runDir) {
  return join(runDir, 'ports.json');
}

export function readStackRecord(runDir) {
  const file = recordPathOf(runDir);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON; run vp.mjs cleanup, then vp.mjs launch`);
  }
}

function samePath(left, right) {
  if (typeof left !== 'string' || left === '') return false;
  return physicalPath(left) === physicalPath(right);
}

export function assertRecordOwner(record, { root, runDir }) {
  if (!samePath(record.worktree, root)) {
    throw new Error(
      `the stack recorded in ${recordPathOf(runDir)} belongs to worktree ${record.worktree ?? '(none recorded)'}, not ${root}. ` +
        `A verify stack serves only the worktree that launched it; run vp.mjs launch in ${root} and drive that stack. Never point this worktree's scripts at another lane's stack.`,
    );
  }
  if (typeof record.stackId !== 'string' || record.stackId === '') {
    throw new Error(
      `the stack recorded in ${recordPathOf(runDir)} has no stack id, so it was started before stacks were tied to a worktree. ` +
        `Run vp.mjs cleanup, then vp.mjs launch, in ${root}.`,
    );
  }
  if (!Number.isInteger(record.serverPort) || record.serverPort <= 0) {
    throw new Error(
      `the stack recorded in ${recordPathOf(runDir)} has no usable serverPort; run vp.mjs cleanup, then vp.mjs launch`,
    );
  }
}

function listenerPids(port) {
  const lsof = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], {
    encoding: 'utf8',
  });
  const pids = lsof.error
    ? []
    : (lsof.stdout ?? '')
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
  if (pids.length > 0 || process.platform === 'darwin') return [...new Set(pids)];
  const ss = spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8' });
  if (ss.error) return [];
  return [...new Set([...ss.stdout.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1])))];
}

function environmentOf(pid) {
  if (process.platform === 'linux') {
    try {
      const env = {};
      for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        if (entry === '') continue;
        const at = entry.indexOf('=');
        if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
      }
      return env;
    } catch {}
  }
  const ps = spawnSync('ps', ['eww', '-p', String(pid)], { encoding: 'utf8' });
  if (ps.error || ps.status !== 0) return undefined;
  const env = {};
  for (const match of ps.stdout.matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(\S*)/g)) {
    env[match[1]] = match[2];
  }
  return env;
}

function stackIdOf(pid) {
  for (let at = pid; at > 1; ) {
    const stackId = environmentOf(at)?.[STACK_ID_ENV];
    if (stackId) return stackId;
    at = Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(at)], { encoding: 'utf8' }).stdout);
  }
  return undefined;
}

function liveStackIds(port) {
  return listenerPids(port).map((pid) => ({ pid, stackId: stackIdOf(pid) }));
}

export function assertLiveStack(record, runDir) {
  const live = liveStackIds(record.serverPort);
  if (live.length === 0) {
    throw new Error(
      `nothing is listening on 127.0.0.1:${record.serverPort}, the port recorded in ${recordPathOf(runDir)}. ` +
        `The stack is gone or another process owns the port; run vp.mjs cleanup, then vp.mjs launch in this worktree.`,
    );
  }
  if (!live.some((entry) => entry.stackId === record.stackId)) {
    const seen = live.map((entry) => entry.stackId ?? '(no stack id)').join(', ');
    throw new Error(
      `the process listening on 127.0.0.1:${record.serverPort} is not the stack recorded in ${recordPathOf(runDir)}: ` +
        `record stackId ${record.stackId}, listener stackId ${seen}. Another lane's stack owns this port; run vp.mjs cleanup, then vp.mjs launch in this worktree.`,
    );
  }
}

export function requireStack({ scriptRoot, env = process.env, live = true } = {}) {
  refusePortPin(env);
  const { root } = callerRoot(scriptRoot, env);
  const runDir = runDirOf(root, env);
  const record = readStackRecord(runDir);
  if (record === undefined) {
    throw new Error(
      `no verify stack in ${runDir}; run vp.mjs launch in ${root} first. This worktree's scripts never fall back to another lane's port.`,
    );
  }
  assertRecordOwner(record, { root, runDir });
  if (live) assertLiveStack(record, runDir);
  return {
    root,
    runDir,
    record,
    serverPort: record.serverPort,
    api: `http://127.0.0.1:${record.serverPort}`,
    homeDir: record.homeDir ?? join(runDir, 'home'),
  };
}

export function allocateStackPort() {
  return new Promise((done, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}
