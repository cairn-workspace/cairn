import { spawn } from 'node:child_process';
import { afterEach, expect, test } from 'vitest';
import { ProcessTree, SESSION_TREE_ENV } from '../src/machine/process-tree.js';

const spawnedPids = new Set<number>();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function forceCleanup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {}
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

afterEach(() => {
  for (const pid of spawnedPids) forceCleanup(pid);
  spawnedPids.clear();
});

function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        cleanup();
        resolve(buf.slice(0, nl).trim());
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`stream ended before newline: ${buf}`));
    };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onEnd);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onEnd);
  });
}

test('kill terminates detached stripped-env child spawned after snapshot', async () => {
  const marker = { env: SESSION_TREE_ENV, value: `qa-5685-post-snap-${process.pid}-${Date.now()}` };
  const script = [
    "const { spawn } = require('node:child_process');",
    "process.stdout.write('READY\\n');",
    "process.stdin.once('data', () => {",
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, env: {}, stdio: 'ignore' });",
    '  child.unref();',
    '  process.stdout.write(String(child.pid) + "\\n");',
    '});',
    'setInterval(() => {}, 1000);',
  ].join('');
  const parent = spawn(process.execPath, ['-e', script], {
    detached: true,
    env: { ...process.env, [marker.env]: marker.value },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  expect(parent.pid).toBeDefined();
  const parentPid = parent.pid as number;
  spawnedPids.add(parentPid);

  expect(await readLine(parent.stdout)).toBe('READY');

  const tree = new ProcessTree(parentPid, marker, 150);
  await tree.snapshot();

  parent.stdin.write('go\n');
  const childPid = Number(await readLine(parent.stdout));
  expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
  spawnedPids.add(childPid);
  expect(isAlive(childPid)).toBe(true);

  await tree.kill();

  expect(isAlive(parentPid)).toBe(false);
  expect(isAlive(childPid)).toBe(false);
});

test('kill expands descendants of marker-discovered processes', async () => {
  const marker = {
    env: SESSION_TREE_ENV,
    value: `qa-5685-marker-desc-${process.pid}-${Date.now()}`,
  };
  const root = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    env: { ...process.env, [marker.env]: marker.value },
    stdio: 'ignore',
  });
  expect(root.pid).toBeDefined();
  const rootPid = root.pid as number;
  spawnedPids.add(rootPid);

  const holderScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, env: {}, stdio: 'ignore' });",
    'child.unref();',
    'process.stdout.write(String(child.pid) + "\\n");',
    'setInterval(() => {}, 1000);',
  ].join('');
  const holder = spawn(process.execPath, ['-e', holderScript], {
    detached: true,
    env: { ...process.env, [marker.env]: marker.value },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  expect(holder.pid).toBeDefined();
  const holderPid = holder.pid as number;
  spawnedPids.add(holderPid);

  const grandchildPid = Number(await readLine(holder.stdout));
  expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
  spawnedPids.add(grandchildPid);
  expect(isAlive(grandchildPid)).toBe(true);

  const tree = new ProcessTree(rootPid, marker, 150);
  await tree.kill();

  expect(isAlive(rootPid)).toBe(false);
  expect(isAlive(holderPid)).toBe(false);
  expect(isAlive(grandchildPid)).toBe(false);
});

test('StepReaper.reap expands descendants of marker-discovered processes', async () => {
  const { StepReaper } = await import('../src/machine/process-tree.js');
  const marker = {
    env: SESSION_TREE_ENV,
    value: `qa-5685-reaper-desc-${process.pid}-${Date.now()}`,
  };
  const holderScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, env: {}, stdio: 'ignore' });",
    'child.unref();',
    'process.stdout.write(String(child.pid) + "\\n");',
    'setInterval(() => {}, 1000);',
  ].join('');
  const holder = spawn(process.execPath, ['-e', holderScript], {
    detached: true,
    env: { ...process.env, [marker.env]: marker.value },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  expect(holder.pid).toBeDefined();
  const holderPid = holder.pid as number;
  spawnedPids.add(holderPid);

  const childPid = Number(await readLine(holder.stdout));
  expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
  spawnedPids.add(childPid);
  expect(isAlive(childPid)).toBe(true);

  const reaper = new StepReaper(marker, 150);
  const reaped = await reaper.reap();

  expect(reaped).toBeGreaterThanOrEqual(2);
  expect(isAlive(holderPid)).toBe(false);
  expect(isAlive(childPid)).toBe(false);
});
