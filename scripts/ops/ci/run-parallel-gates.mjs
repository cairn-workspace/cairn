import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEPARATOR = ' :: ';

export function parseManifest(text) {
  if (typeof text !== 'string') {
    throw new Error('manifest must be a string');
  }
  const tasks = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const sepIndex = raw.indexOf(SEPARATOR);
    if (sepIndex === -1) {
      throw new Error(`invalid manifest line ${index + 1}: missing "${SEPARATOR}" separator`);
    }
    const label = raw.slice(0, sepIndex).trim();
    const command = raw.slice(sepIndex + SEPARATOR.length).trim();
    if (label.length === 0 || command.length === 0) {
      throw new Error(`invalid manifest line ${index + 1}: empty label or command`);
    }
    tasks.push({ label, command });
  }
  if (tasks.length === 0) {
    throw new Error('manifest is empty: at least one gate is required');
  }
  return tasks;
}

export function parseArgs(argv) {
  const defaultConcurrency = Math.min(4, Math.max(1, os.availableParallelism()));
  const opts = {
    concurrency: defaultConcurrency,
    failFast: false,
    manifestPath: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fail-fast') {
      opts.failFast = true;
      continue;
    }
    if (arg === '--concurrency') {
      const raw = argv[i + 1];
      i += 1;
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        throw new Error(`invalid --concurrency value: ${String(raw)}`);
      }
      opts.concurrency = Number.parseInt(raw, 10);
      continue;
    }
    if (arg === '--manifest') {
      const raw = argv[i + 1];
      i += 1;
      if (!raw) {
        throw new Error('missing value for --manifest');
      }
      opts.manifestPath = raw;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

export function runTask(task, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const startedAt = Date.now();
  const isWindows = process.platform === 'win32';
  const shellBin = isWindows ? 'cmd.exe' : '/bin/bash';
  const shellArgs = isWindows
    ? ['/d', '/s', '/c', task.command]
    : ['-eo', 'pipefail', '-c', task.command];

  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const finish = (exitCode, signal, spawnError) => {
      if (settled) {
        return;
      }
      settled = true;
      const durationMs = Date.now() - startedAt;
      const ok = !spawnError && signal === null && exitCode === 0;
      resolve({
        label: task.label,
        command: task.command,
        exitCode,
        signal,
        spawnError: spawnError ? String(spawnError.message ?? spawnError) : null,
        ok,
        durationMs,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    let child;
    try {
      child = spawn(shellBin, shellArgs, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(null, null, error);
      return;
    }

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function formatSeconds(durationMs) {
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function writeTaskResult(result, { writeOut, writeErr, githubActions }) {
  const timing = formatSeconds(result.durationMs);
  const hasOutput = result.stdout.length > 0 || result.stderr.length > 0;
  if (result.ok) {
    if (githubActions && hasOutput) {
      writeOut(`::group::[PASS] ${result.label} (${timing})\n`);
      if (result.stdout.length > 0) {
        writeOut(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
      }
      if (result.stderr.length > 0) {
        writeErr(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
      }
      writeOut('::endgroup::\n');
    } else {
      writeOut(`[PASS] ${result.label} (${timing})\n`);
    }
    return;
  }

  const reason = result.spawnError
    ? `spawn error: ${result.spawnError}`
    : result.signal
      ? `signal ${result.signal}`
      : `exit ${result.exitCode}`;
  if (githubActions) {
    writeErr(`::error::Gate failed: ${result.label} (${reason}, ${timing})\n`);
  }
  writeErr(`[FAIL] ${result.label} (${reason}, ${timing})\n`);
  if (result.stdout.length > 0) {
    writeOut(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  }
  if (result.stderr.length > 0) {
    writeErr(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  }
}

export async function runParallelGates(tasks, options = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('tasks must be a non-empty array');
  }
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, tasks.length));
  const failFast = Boolean(options.failFast);
  const writeOut = options.writeOut ?? ((chunk) => process.stdout.write(chunk));
  const writeErr = options.writeErr ?? ((chunk) => process.stderr.write(chunk));
  const githubActions = options.githubActions ?? process.env.GITHUB_ACTIONS === 'true';
  const startedAt = Date.now();

  const results = new Array(tasks.length);
  let nextIndex = 0;
  let hasFailure = false;

  async function worker() {
    while (true) {
      if (failFast && hasFailure) {
        return;
      }
      const idx = nextIndex;
      if (idx >= tasks.length) {
        return;
      }
      nextIndex += 1;
      const result = await runTask(tasks[idx], options);
      results[idx] = result;
      if (!result.ok) {
        hasFailure = true;
      }
      writeTaskResult(result, { writeOut, writeErr, githubActions });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failedLabels = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const res = results[i];
    if (!res) {
      skipped += 1;
      continue;
    }
    if (res.ok) {
      passed += 1;
    } else {
      failed += 1;
      failedLabels.push(res.label);
    }
  }

  const durationMs = Date.now() - startedAt;
  const ok = failed === 0 && passed === tasks.length;
  const summaryLine = `[parallel-gates] ${passed}/${tasks.length} passed, ${failed} failed, ${skipped} skipped in ${formatSeconds(durationMs)} (concurrency=${concurrency})\n`;
  if (ok) {
    writeOut(summaryLine);
  } else {
    writeErr(summaryLine);
    if (failedLabels.length > 0) {
      writeErr(`[parallel-gates] failed: ${failedLabels.join(', ')}\n`);
    }
  }

  return {
    ok,
    total: tasks.length,
    passed,
    failed,
    skipped,
    durationMs,
    results,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rawManifest = opts.manifestPath
    ? fs.readFileSync(opts.manifestPath, 'utf8')
    : await readStdin();
  const tasks = parseManifest(rawManifest);
  const summary = await runParallelGates(tasks, {
    concurrency: opts.concurrency,
    failFast: opts.failFast,
  });
  process.exit(summary.ok ? 0 : 1);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((error) => {
    process.stderr.write(
      `[parallel-gates] error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
