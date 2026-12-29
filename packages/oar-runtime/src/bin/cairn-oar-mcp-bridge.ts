#!/usr/bin/env node
import process from 'node:process';
import { runStdioMcpBridge } from '../mcp/mcp-bridge.ts';

function usage(): string {
  return 'usage: cairn-oar-mcp-bridge [mcp-bridge] --socket <path>';
}

function socketPathFromArgv(argv: readonly string[]): string | null {
  const args = [...argv];
  if (args[0] === 'mcp-bridge') args.shift();
  if (args.includes('--help') || args.includes('-h')) {
    return null;
  }
  let socketPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--socket') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${usage()}: --socket requires a path`);
      }
      socketPath = value;
      index += 1;
    } else {
      throw new Error(`${usage()}: unexpected argument ${arg}`);
    }
  }
  if (socketPath === undefined) throw new Error(`${usage()}: missing --socket <path>`);
  return socketPath;
}

try {
  const socketPath = socketPathFromArgv(process.argv.slice(2));
  if (socketPath === null) {
    process.stdout.write(`${usage()}\n`);
  } else {
    await runStdioMcpBridge({ socketPath });
  }
} catch (error) {
  const message = error instanceof Error && error.message !== '' ? error.message : String(error);
  process.stderr.write(`cairn-oar-mcp-bridge: ${message}\n`);
  process.exitCode = 1;
}
