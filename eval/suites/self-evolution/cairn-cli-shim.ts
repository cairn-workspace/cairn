import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runTaskCliCommand } from '@cairn/shared/task-cli';

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const logPath = process.env.CAIRN_EVAL_CLI_LOG;
  let outBuf = '';
  let errBuf = '';
  const code = await runTaskCliCommand(rawArgs, {
    command: 'cairn',
    env: process.env,
    cwd: process.cwd(),
    stdin: process.stdin,
    stdinIsTty: Boolean(process.stdin.isTTY),
    writeOut: (text) => {
      if (logPath && outBuf.length < 4000) outBuf += text;
      process.stdout.write(text);
    },
    writeErr: (text) => {
      if (logPath && errBuf.length < 4000) errBuf += text;
      process.stderr.write(text);
    },
  });
  if (logPath) {
    try {
      const userArgs = rawArgs[0] === '--home' && rawArgs.length >= 2 ? rawArgs.slice(2) : rawArgs;
      mkdirSync(dirname(logPath), { recursive: true });
      const entry = {
        command: ['cairn', ...userArgs].join(' '),
        exitCode: code,
        stdout: outBuf.slice(0, 4000),
        stderr: errBuf.slice(0, 4000),
      };
      appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
    } catch {
      // Never let telemetry logging alter CLI exit behavior.
    }
  }
  process.exitCode = code;
}

void main();
