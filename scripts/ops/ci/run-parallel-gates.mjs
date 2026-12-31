#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONCURRENCY = 4;

export function parseGateTasks(text) {
  const tasks = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = raw.indexOf(' :: ');
    if (sep === -1) {
      throw new Error(`Invalid gate task on line ${i + 1}: expected "<label> :: <command>"`);
    }
    const label = raw.slice(0, sep).trim();
    const command = raw.slice(sep + 4).trim();
    if (!label) {
      throw new Error(`Invalid gate task on line ${i + 1}: label must not be empty`);
    }
    if (!command) {
      throw new Error(`Invalid gate task on line ${i + 1}: command must not be empty`);
    }
    tasks.push({ label, command });
  }
  if (tasks.length === 0) {
    throw new Error('No gate tasks provided (refusing to succeed with empty task list)');
  }
  return tasks;
}

function runOneTask(task, { cwd, env }) {
  return new Promise((resolveTask) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolveTask({
        label: task.label,
        command: task.command,
        elapsedMs: Date.now() - startedAt,
        stdout,
        stderr,
        ...outcome,
      });
    };

    const child = spawn('bash', ['-euo', 'pipefail', '-c', task.command], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      finish({ ok: false, exitCode: null, signal: null, error: error.message });
    });
    child.on('close', (code, signal) => {
      finish({
        ok: code === 0 && signal == null,
        exitCode: code,
        signal,
        error: null,
      });
    });
  });
}

export async function runParallelGates(
  tasks,
  {
    concurrency = DEFAULT_CONCURRENCY,
    cwd = process.cwd(),
    env = process.env,
    logger = (msg) => console.log(msg),
    errorLogger = (msg) => console.error(msg),
  } = {},
) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency value: ${concurrency}`);
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('No gate tasks provided (refusing to succeed with empty task list)');
  }

  const totalStart = Date.now();
  const results = new Array(tasks.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await runOneTask(tasks[idx], { cwd, env });
    }
  };

  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const completed = results.filter(Boolean);
  const failed = completed.filter((item) => !item.ok);
  const sorted = [...completed].sort((a, b) => b.elapsedMs - a.elapsedMs);
  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(1);
  const gha = env.GITHUB_ACTIONS === 'true';

  logger(
    `[parallel-gates] Ran ${completed.length}/${tasks.length} tasks (concurrency=${workerCount}) in ${totalSec}s`,
  );
  for (const item of sorted) {
    const status = item.ok ? 'PASS' : 'FAIL';
    const sec = (item.elapsedMs / 1000).toFixed(1).padStart(5);
    logger(`[parallel-gates] ${status} ${sec}s  ${item.label}`);
  }

  for (const item of failed) {
    const detail = item.error
      ? `error=${item.error}`
      : item.signal
        ? `signal=${item.signal}`
        : `exit=${item.exitCode}`;
    if (gha) errorLogger(`::group::FAIL ${item.label} (${detail})`);
    else errorLogger(`--- FAIL ${item.label} (${detail}) ---`);
    if (gha) errorLogger(`::error::${item.label} failed (${detail})`);
    if (item.stdout.trim()) errorLogger(item.stdout.trimEnd());
    if (item.stderr.trim()) errorLogger(item.stderr.trimEnd());
    if (gha) errorLogger('::endgroup::');
  }

  const ok = failed.length === 0 && completed.length === tasks.length;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    results: completed,
    failed,
  };
}

export function parseCliArgs(argv) {
  const opts = { concurrency: DEFAULT_CONCURRENCY, file: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--concurrency') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency value: ${raw}`);
      }
      opts.concurrency = parsed;
    } else if (arg === '--file') {
      const raw = argv[++i];
      if (!raw) throw new Error('--file requires a path');
      opts.file = resolve(raw);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const raw = opts.file ? readFileSync(opts.file, 'utf8') : readFileSync(0, 'utf8');
  const tasks = parseGateTasks(raw);
  const summary = await runParallelGates(tasks, { concurrency: opts.concurrency });
  process.exitCode = summary.exitCode;
}

const isEntrypoint =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[parallel-gates] ERROR: ${err.message}`);
    process.exit(1);
  });
}
