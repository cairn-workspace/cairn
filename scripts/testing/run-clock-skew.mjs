#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function parseCli(argv) {
  let days = 30;
  const sepIndex = argv.indexOf('--');
  const flagArgs = sepIndex === -1 ? argv : argv.slice(0, sepIndex);
  const cmdArgs = sepIndex === -1 ? [] : argv.slice(sepIndex + 1);
  for (let i = 0; i < flagArgs.length; i += 1) {
    if (flagArgs[i] === '--days' && i + 1 < flagArgs.length) {
      days = Number(flagArgs[i + 1]);
      i += 1;
    } else if (flagArgs[i].startsWith('--days=')) {
      days = Number(flagArgs[i].slice('--days='.length));
    }
  }
  if (!Number.isFinite(days)) {
    throw new Error(`invalid --days value: ${days}`);
  }
  const command = cmdArgs.length > 0 ? cmdArgs : ['pnpm', 'test'];
  return { days, command };
}

function main() {
  const { days, command } = parseCli(process.argv.slice(2));
  const preloadUrl = pathToFileURL(resolve(import.meta.dirname, 'clock-skew-preload.mjs')).href;
  const existingNodeOptions = process.env.NODE_OPTIONS?.trim() ?? '';
  const importFlag = `--import=${preloadUrl}`;
  const nextNodeOptions = existingNodeOptions.includes(importFlag)
    ? existingNodeOptions
    : [existingNodeOptions, importFlag].filter(Boolean).join(' ');

  const result = spawnSync(command[0], command.slice(1), {
    stdio: 'inherit',
    env: {
      ...process.env,
      CAIRN_CLOCK_SKEW_DAYS: String(days),
      NODE_OPTIONS: nextNodeOptions,
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (import.meta.main) main();
