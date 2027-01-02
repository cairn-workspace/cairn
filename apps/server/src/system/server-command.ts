import { BRAND } from '@cairn/shared';
import { runLocalApiCommand } from '@cairn/shared/local-api-command';
import { runPasswordCommand } from '@cairn/shared/owner-password';
import { isTaskCliInvocation, runTaskCliCommand } from '@cairn/shared/task-cli';
import { runTokenCommand } from '@cairn/shared/token-command';
import { searchCairnDocs } from '../runtime/coordinator/cairn-docs-search.js';
import { runPairCommand } from './pair-command.js';

export interface ServerCommandIo {
  env: NodeJS.ProcessEnv;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

function tokenUsage(): string {
  return `Usage: ${BRAND.cliCommandName} token [--rotate]\n\nPrint or rotate the owner access token.\n`;
}

function passwordUsage(): string {
  return `Usage: ${BRAND.cliCommandName} password\n\nSet or rotate the owner password.\n`;
}

function docsSearchUsage(): string {
  return `Usage: ${BRAND.cliCommandName} docs-search <query> [--lang en|zh] [--limit N]\n`;
}

function serverUsage(): string {
  const cmd = BRAND.cliCommandName;
  return [
    `Usage: ${cmd} [command]`,
    '',
    `Run \`${cmd}\` with no arguments to start the server (configured via PORT, HOST, CAIRN_HOME).`,
    '',
    'Commands:',
    '  token [--rotate]   Print or rotate the owner access token',
    '  password           Set or rotate the owner password',
    '  pair               Generate a pairing code for a device',
    '  docs-search <q>    Search bundled Cairn documentation',
    '  local-api          Manage the local API bridge',
    '  run, ls, status, logs, attach, send, stop, ...  Task CLI commands',
    '',
    'Options:',
    '  -h, --help         Show this usage message and exit',
    '',
  ].join('\n');
}

function isValidDocsSearchLang(value: string): boolean {
  const lowered = value.trim().toLowerCase();
  return (
    lowered === 'en' ||
    lowered === 'en-us' ||
    lowered === 'zh' ||
    lowered === 'zh-cn' ||
    lowered === 'zh-hans'
  );
}

function runDocsSearchCommand(args: readonly string[], io: ServerCommandIo): number {
  const doubleDashIdx = args.indexOf('--');
  const optionSlice = doubleDashIdx === -1 ? args : args.slice(0, doubleDashIdx);
  if (hasHelpFlag(optionSlice)) {
    io.writeOut(docsSearchUsage());
    return 0;
  }
  const queryParts: string[] = [];
  let lang: string | undefined;
  let limit: number | undefined;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (arg === '--lang' || arg.startsWith('--lang=')) {
        const inline = arg.startsWith('--lang=');
        const next = inline ? arg.slice('--lang='.length) : args[i + 1];
        if (next === undefined || next.trim() === '' || (!inline && next.startsWith('-'))) {
          io.writeErr(`Missing value for --lang.\n${docsSearchUsage()}`);
          return 1;
        }
        if (!isValidDocsSearchLang(next)) {
          io.writeErr(
            `Invalid --lang value: ${next}. Supported values: en, zh.\n${docsSearchUsage()}`,
          );
          return 1;
        }
        lang = next;
        if (!inline) i += 1;
        continue;
      }
      if (arg === '--limit' || arg.startsWith('--limit=')) {
        const inline = arg.startsWith('--limit=');
        const next = inline ? arg.slice('--limit='.length) : args[i + 1];
        if (next === undefined || !/^[1-9]\d*$/.test(next.trim())) {
          const detail = next === undefined || next === '' ? '' : `: ${next}`;
          io.writeErr(
            `Invalid --limit value${detail}. Expected a positive integer.\n${docsSearchUsage()}`,
          );
          return 1;
        }
        const parsed = Number.parseInt(next.trim(), 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          io.writeErr(
            `Invalid --limit value: ${next}. Expected a positive integer.\n${docsSearchUsage()}`,
          );
          return 1;
        }
        limit = parsed;
        if (!inline) i += 1;
        continue;
      }
      if (arg === '--json') continue;
      if (arg.startsWith('-')) {
        io.writeErr(
          `Unknown option for \`${BRAND.cliCommandName} docs-search\`: ${arg}\n${docsSearchUsage()}`,
        );
        return 1;
      }
    }
    queryParts.push(arg);
  }
  const query = queryParts.join(' ').trim();
  if (query === '') {
    io.writeErr(docsSearchUsage());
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
  if (command === undefined) return null;
  if (command === '--help' || command === '-h' || command === 'help') {
    io.writeOut(serverUsage());
    return 0;
  }
  if (command.startsWith('-')) {
    io.writeErr(`Unknown option: ${command}\n\n${serverUsage()}`);
    return 1;
  }
  if (command === 'token') {
    if (hasHelpFlag(rest)) {
      io.writeOut(tokenUsage());
      return 0;
    }
    let rotate = false;
    for (const arg of rest) {
      if (arg === '--rotate') {
        rotate = true;
      } else {
        io.writeErr(
          `Unknown option for \`${BRAND.cliCommandName} token\`: ${arg}\n${tokenUsage()}`,
        );
        return 1;
      }
    }
    return runTokenCommand({ rotate, command: BRAND.cliCommandName }, io);
  }
  if (command === 'password') {
    if (hasHelpFlag(rest)) {
      io.writeOut(passwordUsage());
      return 0;
    }
    if (rest.length > 0) {
      io.writeErr(
        `Unknown option for \`${BRAND.cliCommandName} password\`: ${rest[0]}\n${passwordUsage()}`,
      );
      return 1;
    }
    return runPasswordCommand({ ...io, command: BRAND.cliCommandName });
  }
  if (command === 'pair') return runPairCommand(rest, io);
  if (command === 'docs-search') return runDocsSearchCommand(rest, io);
  io.writeErr(
    `\`${BRAND.runnerCommandName} ${command}\` is a Runner command. This \`${BRAND.cliCommandName}\` is the server, which takes no command except \`token\`, \`password\`, \`pair\`, \`docs-search\`, \`local-api\`, and task CLI commands (\`run\`, \`ls\`, \`wait\`, \`logs\`, \`attach\`, \`send\`, \`stop\`, \`steer\`, \`cancel\`, \`retry\`, \`archive\`, \`questions\`, \`answer\`, \`approve\`, \`decline\`, \`artifacts\`, \`helpers\`, \`pr\`, \`chat\`, \`history\`, \`memory\`, \`api\`, \`status\`, \`open\`); run it with no arguments to serve.\nTo run tasks on this computer, install the Runner with \`curl -fsSL <server-url>/install-runner.sh | sh\` (the add-computer page shows the exact command) and run it there; this server binary only serves.\n`,
  );
  return 1;
}
