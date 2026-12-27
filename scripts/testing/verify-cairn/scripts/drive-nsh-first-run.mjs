#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildNshTestArgs, parseDriveNshArgs, resolveNshBinary } from './drive-nsh-live.mjs';
import { requireStack } from './stack-record.mjs';

const SCRIPT_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const LOOPBACK = '127.0.0.1';

const listen = (server, port = 0) =>
  new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, LOOPBACK, () => done(server.address().port));
  });

export async function openLine(targetPort) {
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  };
  const line = createServer((near) => {
    const far = connect(targetPort, LOOPBACK);
    track(near);
    track(far);
    near.on('close', () => far.destroy());
    far.on('close', () => near.destroy());
    near.pipe(far).pipe(near);
  });
  const port = await listen(line);
  const down = async () => {
    if (!line.listening) return;
    const closed = new Promise((done) => line.close(done));
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  const up = async () => {
    if (!line.listening) await listen(line, port);
  };
  return { server: `http://${LOOPBACK}:${port}`, down, up };
}

export function firstRunSource(run) {
  return `import { firstRunJourney } from "./journeys/first-run";\n\nfirstRunJourney(${JSON.stringify(run)});\n`;
}

async function launchStack() {
  const launch = spawn(process.execPath, [fileURLToPath(new URL('launch.mjs', import.meta.url))], {
    cwd: SCRIPT_ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ended = new Promise((done) => launch.once('close', done));
  const stop = async () => {
    launch.kill('SIGTERM');
    await ended;
  };
  const ready = await new Promise((done) => {
    createInterface({ input: launch.stdout }).on('line', (text) => {
      if (text.startsWith('verify stack ready')) done(true);
    });
    void ended.then(() => done(false));
  });
  if (!ready) throw new Error('the empty server did not start; its reason is above');
  return { stack: requireStack({ scriptRoot: SCRIPT_ROOT }), stop };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.some((arg) => arg.startsWith('--screens=')))
    throw new Error('first-run walks one fixed path; --screens is for the live case');
  const { target, scheme, dryRun } = parseDriveNshArgs(argv);
  const appDir = join(SCRIPT_ROOT, 'apps', 'nsh');
  const out =
    process.env.VERIFY_EVIDENCE_DIR ??
    join(SCRIPT_ROOT, '.claude', 'verify-evidence', `nsh-first-run-${Date.now()}`);
  const name = `VerifyFirstRun${process.pid}.test.tsx`;
  const nshArgs = buildNshTestArgs({ testRelPath: name, target });
  if (dryRun) {
    console.log(JSON.stringify({ target, scheme, nshArgs, evidenceDir: out }, null, 2));
    return 0;
  }
  mkdirSync(out, { recursive: true });
  const file = join(appDir, name);
  const { stack, stop } = await launchStack();
  const line = await openLine(Number(new URL(stack.api).port));
  writeFileSync(
    file,
    firstRunSource({ server: line.server, pictures: target === 'macos' ? out : null, scheme }),
  );
  let status = 1;
  try {
    status = await new Promise((done, fail) => {
      const child = spawn(resolveNshBinary(), nshArgs, {
        cwd: appDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const input of [child.stdout, child.stderr])
        createInterface({ input }).on('line', (text) => {
          console.log(text);
          const asked = /first-run line (down|up)/.exec(text);
          if (asked) line[asked[1]]().catch(fail);
        });
      child.once('error', fail);
      child.once('close', (code) => done(code ?? 1));
    });
  } finally {
    rmSync(file, { force: true });
    await line.down();
    await stop();
  }
  const screenshots = readdirSync(out).filter((entry) => entry.endsWith('.png'));
  writeFileSync(
    join(out, 'nsh-first-run-summary.json'),
    `${JSON.stringify({ target, scheme, screenshots, exitCode: status }, null, 2)}\n`,
  );
  console.log(`pictures: ${screenshots.length > 0 ? out : 'none (headless)'}`);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(await main());
}
