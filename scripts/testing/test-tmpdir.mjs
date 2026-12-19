import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const allocations = new Map();
const removal = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function procProcesses(names) {
  return names
    .filter((name) => /^\d+$/.test(name))
    .map((name) => ({
      pid: Number(name),
      paths() {
        const cwd = readlinkSync(`/proc/${name}/cwd`).replace(/ \(deleted\)$/, '');
        return [cwd, ...readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0')];
      },
    }));
}

function listingRows(command, args) {
  return (spawnSync(command, args, { encoding: 'utf8' }).stdout ?? '').split('\n');
}

const PROC_CWD_SCRIPT = `
import ctypes
import json
import sys

PROC_PIDVNODEPATHINFO = 9
INFO_SIZE = 2352
CWD_PATH_OFFSET = 152
CWD_PATH_END = 1176

libc = ctypes.CDLL("/usr/lib/libc.dylib")
proc_pidinfo = libc.proc_pidinfo
proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
proc_pidinfo.restype = ctypes.c_int
rows = []
for pid in json.load(sys.stdin):
    info = ctypes.create_string_buffer(INFO_SIZE)
    result = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, info, INFO_SIZE)
    if result != INFO_SIZE:
        continue
    path = info.raw[CWD_PATH_OFFSET:CWD_PATH_END].split(b"\\0", 1)[0].decode(errors="replace")
    if path:
        rows.append([pid, path])
json.dump(rows, sys.stdout, separators=(",", ":"))
`;

function procCwds(pids) {
  const result = spawnSync('python3', ['-I', '-c', PROC_CWD_SCRIPT], {
    input: JSON.stringify(pids),
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) return null;
  try {
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) return null;
    return rows.filter(
      (row) => Array.isArray(row) && Number.isInteger(row[0]) && typeof row[1] === 'string',
    );
  } catch {
    return null;
  }
}

function lsofCwds(user) {
  const rows = [];
  let pid;
  for (const row of listingRows('/usr/sbin/lsof', [
    ...['-w', '-n', '-P', '-a', '-u', user, '-d', 'cwd', '-Fpn'],
  ])) {
    if (row.startsWith('p')) pid = Number(row.slice(1));
    else if (row.startsWith('n')) rows.push([pid, row.slice(1)]);
  }
  return rows;
}

function listedProcesses() {
  const found = new Map();
  const add = (pid, ...paths) => {
    const known = found.get(pid) ?? [];
    found.set(pid, known.concat(paths));
  };
  const user = String(process.getuid());
  const pids = [];
  for (const row of listingRows('/bin/ps', ['-U', user, '-ww', '-o', 'pid=,command='])) {
    const [id, ...commandArguments] = row.trim().split(/\s+/);
    if (!id) continue;
    const pid = Number(id);
    pids.push(pid);
    add(pid, ...commandArguments);
  }
  for (const [pid, path] of procCwds(pids) ?? lsofCwds(user)) add(pid, path);
  return [...found].map(([id, paths]) => ({ pid: id, paths: () => paths }));
}

function runningProcesses() {
  try {
    return procProcesses(readdirSync('/proc'));
  } catch {
    return process.platform === 'darwin' ? listedProcesses() : [];
  }
}

function reapProcessesUnder(path, processes) {
  if (!existsSync(path)) return;
  const roots = new Set([path, realpathSync(path)]);
  const inside = (candidate) =>
    [...roots].some((root) => candidate === root || candidate.startsWith(`${root}/`));
  for (const candidate of processes ?? runningProcesses()) {
    if (candidate.pid === process.pid) continue;
    try {
      if (!candidate.paths().some(inside)) continue;
      process.kill(candidate.pid, 'SIGKILL');
    } catch {}
  }
}

function removeTree(path, scan) {
  for (let attempt = 0; ; attempt += 1) {
    reapProcessesUnder(path, attempt === 0 ? scan : undefined);
    let failure;
    try {
      rmSync(path, removal);
    } catch (error) {
      failure = error;
    }
    if (!failure && !existsSync(path)) return;
    if (attempt >= 3) {
      throw failure ?? new Error(`Temporary directory ${path} reappeared after removal`);
    }
  }
}

export function testTempPrefix(runId) {
  return `ct-${runId.slice(0, 8)}-`;
}

export function testTempRoot() {
  return process.env.CAIRN_TEST_TEMP_ROOT ?? tmpdir();
}

export function createTestTempRun({ runId = randomUUID() } = {}) {
  if (typeof runId !== 'string' || !/^[a-f0-9-]{36}$/.test(runId)) {
    throw new TypeError('runId must be a UUID');
  }
  const owned = new Set();
  const release = (path, scan) => {
    if (!owned.has(path)) return false;
    removeTree(path, scan);
    owned.delete(path);
    allocations.delete(path);
    return true;
  };
  return {
    runId,
    env: { CAIRN_TEST_RUN_ID: runId },
    allocate(prefix = 'fixture-', root = testTempRoot()) {
      if (typeof prefix !== 'string' || !/^[a-zA-Z0-9_-]*$/.test(prefix)) {
        throw new TypeError('prefix must contain only letters, digits, underscores or hyphens');
      }
      const path = mkdtempSync(join(root, `${testTempPrefix(runId)}${prefix}`));
      try {
        if (process.env.CAIRN_TEST_TEMP_STRICT === '1' && process.env.CAIRN_TEST_TEMP_REPORT) {
          appendFileSync(
            process.env.CAIRN_TEST_TEMP_REPORT,
            `${JSON.stringify({ kind: 'allocation', path, runId })}\n`,
          );
        }
      } catch (error) {
        removeTree(path);
        throw error;
      }
      owned.add(path);
      allocations.set(path, runId);
      return path;
    },
    release(path) {
      return release(path);
    },
    releaseMany(paths) {
      const scan = runningProcesses();
      for (const path of paths) release(path, scan);
    },
    cleanup() {
      const errors = [];
      const scan = runningProcesses();
      for (const path of owned) {
        try {
          release(path, scan);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Temporary directory cleanup failed');
    },
  };
}

const defaultRun = createTestTempRun({ runId: process.env.CAIRN_TEST_RUN_ID || randomUUID() });
process.env.CAIRN_TEST_RUN_ID = defaultRun.runId;

export const testTempRunId = defaultRun.runId;
export const makeTestTempDir = defaultRun.allocate;
export const releaseTestTempDir = defaultRun.release;
export const releaseTestTempDirs = defaultRun.releaseMany;
export const cleanupTestTempDirs = defaultRun.cleanup;

process.once('exit', () => {
  for (const [path, runId] of allocations) {
    try {
      if (process.env.CAIRN_TEST_TEMP_STRICT === '1' && existsSync(path)) {
        console.error(`test-tmpdir: survivor ${path}`);
        if (process.exitCode === undefined || Number(process.exitCode) === 0) process.exitCode = 1;
        if (process.env.CAIRN_TEST_TEMP_REPORT) {
          appendFileSync(
            process.env.CAIRN_TEST_TEMP_REPORT,
            `${JSON.stringify({ kind: 'leak', path, runId })}\n`,
          );
        }
      }
      removeTree(path);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
});
