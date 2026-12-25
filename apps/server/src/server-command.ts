import { BRAND } from '@cairn/shared';
import { runLocalApiCommand } from '@cairn/shared/local-api-command';
import { runPasswordCommand } from '@cairn/shared/owner-password';
import { isTaskCliInvocation, runTaskCliCommand } from '@cairn/shared/task-cli';
import { runTokenCommand } from '@cairn/shared/token-command';
import { runPairCommand } from './pair-command.js';
import { searchCairnDocs } from './services/coordinator/cairn-docs-search.js';

export interface ServerCommandIo {
  env: NodeJS.ProcessEnv;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

function runDocsSearchCommand(args: readonly string[], io: ServerCommandIo): number {
  const queryParts: string[] = [];
  let lang: string | undefined;
  let limit: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--lang') {
      lang = args[i + 1];
      i += 1;
      continue;
    }
    if (arg === '--limit') {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed)) limit = parsed;
      i += 1;
      continue;
    }
    if (arg === '--json') continue;
    queryParts.push(arg);
  }
  const query = queryParts.join(' ').trim();
  if (query === '') {
    io.writeErr(`Usage: ${BRAND.cliCommandName} docs-search <query> [--lang en|zh] [--limit N]\n`);
    return 1;
  }
  const hits = searchCairnDocs({
    query,
    ...(lang !== undefined ? { lang } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  io.writeOut(`${JSON.stringify(hits, null, 2)}\n`);
  return 0;
}

export async function runAsyncServerCommand(
  args: readonly string[],
  io: ServerCommandIo,
): Promise<number | null> {
  if (isTaskCliInvocation(args)) {
    return runTaskCliCommand(args, {
      ...io,
      command: BRAND.cliCommandName,
      cwd: process.cwd(),
      stdin: process.stdin,
      stdinIsTty: process.stdin.isTTY === true,
    });
  }
  const [command, ...rest] = args;
  if (command === 'local-api') {
    return runLocalApiCommand(rest, { ...io, command: BRAND.cliCommandName });
  }
  return runServerCommand(args, io);
}

export function runServerCommand(args: readonly string[], io: ServerCommandIo): number | null {
  const [command, ...rest] = args;
  if (command === undefined || command.startsWith('-')) return null;
  if (command === 'token')
    return runTokenCommand(
      { rotate: rest.includes('--rotate'), command: BRAND.cliCommandName },
      io,
    );
  if (command === 'password') return runPasswordCommand({ ...io, command: BRAND.cliCommandName });
  if (command === 'pair') return runPairCommand(rest, io);
  if (command === 'docs-search') return runDocsSearchCommand(rest, io);
  io.writeErr(
    `\`${BRAND.runnerCommandName} ${command}\` is a Runner command. This \`${BRAND.cliCommandName}\` is the server, which takes no command except \`token\`, \`password\`, \`pair\`, \`docs-search\`, \`local-api\`, and task CLI commands (\`run\`, \`ls\`, \`wait\`, \`logs\`, \`attach\`, \`send\`, \`stop\`, \`cancel\`, \`retry\`, \`archive\`, \`questions\`, \`answer\`, \`approve\`, \`decline\`, \`artifacts\`, \`helpers\`, \`pr\`, \`chat\`, \`history\`, \`api\`, \`status\`, \`open\`); run it with no arguments to serve.\nTo run tasks on this computer, install the Runner with \`curl -fsSL <server-url>/install-runner.sh | sh\` (the add-computer page shows the exact command) and run it there; this server binary only serves.\n`,
  );
  return 1;
}
