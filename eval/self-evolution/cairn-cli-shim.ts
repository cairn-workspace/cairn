import { runTaskCliCommand } from '@cairn/shared/task-cli';

async function main(): Promise<void> {
  const code = await runTaskCliCommand(process.argv.slice(2), {
    command: 'cairn',
    env: process.env,
    cwd: process.cwd(),
    stdin: process.stdin,
    stdinIsTty: Boolean(process.stdin.isTTY),
    writeOut: (text) => process.stdout.write(text),
    writeErr: (text) => process.stderr.write(text),
  });
  process.exitCode = code;
}

void main();
