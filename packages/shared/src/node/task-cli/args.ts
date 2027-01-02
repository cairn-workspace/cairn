import { CAIRN_API_CLI_DOMAINS, listCliApiDomains } from '../../protocol/client-api/index.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';

export const TASK_CLI_COMMANDS = new Set([
  'run',
  'ls',
  'wait',
  'logs',
  'attach',
  'send',
  'status',
  'open',
  'stop',
  'steer',
  'cancel',
  'retry',
  'archive',
  'questions',
  'answer',
  'approve',
  'decline',
  'artifacts',
  'helpers',
  'pr',
  'chat',
  'history',
  'memory',
  'api',
] as const);

export type TaskCliSubcommand =
  | 'run'
  | 'ls'
  | 'wait'
  | 'logs'
  | 'attach'
  | 'send'
  | 'status'
  | 'open'
  | 'stop'
  | 'steer'
  | 'cancel'
  | 'retry'
  | 'archive'
  | 'questions'
  | 'answer'
  | 'approve'
  | 'decline'
  | 'artifacts'
  | 'helpers'
  | 'pr'
  | 'chat'
  | 'history'
  | 'memory'
  | 'api';

const VALUED_FLAGS = new Set([
  '--home',
  '--host',
  '--harness',
  '--provider',
  '--model',
  '--effort',
  '--machine',
  '--helper-policy',
  '--new-workspace',
  '--workspace',
  '--cwd',
  '--title',
  '--output-schema',
  '--tail',
  '--timeout',
  '--poll-ms',
  '--section',
  '--name',
  '--task',
  '--limit',
  '--data',
  '--project',
  '--thread',
]);

const BOOLEAN_FLAGS = new Set([
  '--wait',
  '--no-wait',
  '-q',
  '--quiet',
  '--json',
  '-f',
  '--follow',
  '--all',
  '--chat',
  '-h',
  '--help',
]);

const GLOBAL_FLAGS = new Set(['--home', '--host', '--json', '-h', '--help']);

const EMPTY_FLAGS: ReadonlySet<string> = new Set();

const SUBCOMMAND_FLAGS: Record<TaskCliSubcommand, ReadonlySet<string>> = {
  run: new Set([
    '--harness',
    '--provider',
    '--model',
    '--effort',
    '--machine',
    '--helper-policy',
    '--new-workspace',
    '--workspace',
    '--cwd',
    '--title',
    '--output-schema',
    '--wait',
    '--no-wait',
    '--timeout',
    '--poll-ms',
    '-q',
    '--quiet',
  ]),
  ls: new Set(['--all', '--section']),
  wait: new Set(['--timeout', '--poll-ms', '--output-schema', '-q', '--quiet']),
  logs: new Set(['--tail', '-f', '--follow']),
  attach: EMPTY_FLAGS,
  send: EMPTY_FLAGS,
  status: EMPTY_FLAGS,
  open: new Set(['--name']),
  stop: new Set(['--chat', '--thread', '--project']),
  steer: new Set(['--thread', '--project']),
  cancel: EMPTY_FLAGS,
  retry: EMPTY_FLAGS,
  archive: EMPTY_FLAGS,
  questions: new Set(['--task']),
  answer: EMPTY_FLAGS,
  approve: EMPTY_FLAGS,
  decline: EMPTY_FLAGS,
  artifacts: EMPTY_FLAGS,
  helpers: EMPTY_FLAGS,
  pr: EMPTY_FLAGS,
  chat: new Set(['--project', '--thread', '--wait', '--no-wait', '--timeout', '--poll-ms']),
  history: new Set(['--thread', '--project', '--limit']),
  memory: new Set(['--project', '--thread']),
  api: new Set(['--data']),
};

export function validateTaskCliSubcommandFlags(
  subcommand: TaskCliSubcommand,
  flags: ParsedTaskCliArgs['flags'],
): void {
  const allowed = SUBCOMMAND_FLAGS[subcommand];
  for (const flag of flags.keys()) {
    if (!GLOBAL_FLAGS.has(flag) && !allowed.has(flag)) {
      throw new TaskCliError(
        `Unknown option ${flag} for ${subcommand}.`,
        TASK_CLI_EXIT.usage,
        'UNKNOWN_OPTION',
      );
    }
  }
}

const SUBCOMMAND_MAX_POSITIONALS: Partial<Record<TaskCliSubcommand, number>> = {
  ls: 0,
  status: 0,
  questions: 0,
  history: 0,
  open: 1,
  wait: 1,
  logs: 1,
  attach: 1,
  cancel: 1,
  retry: 1,
  archive: 1,
  artifacts: 1,
  helpers: 1,
  pr: 1,
  approve: 1,
  decline: 1,
  steer: 1,
  api: 2,
};

export function validateTaskCliSubcommandPositionals(
  subcommand: TaskCliSubcommand,
  positional: readonly string[],
  flags: ParsedTaskCliArgs['flags'],
): void {
  let maxPositionals = SUBCOMMAND_MAX_POSITIONALS[subcommand];
  if (subcommand === 'stop' && !flagBool(flags, '--chat')) {
    maxPositionals = 1;
  } else if (subcommand === 'memory') {
    if (positional[0] === 'ls') {
      maxPositionals = 1;
    } else if (positional[0] === 'compaction') {
      maxPositionals = 2;
    }
  }
  if (maxPositionals !== undefined && positional.length > maxPositionals) {
    const unexpected = positional[maxPositionals];
    throw new TaskCliError(
      `Unexpected argument ${unexpected} for ${subcommand}.`,
      TASK_CLI_EXIT.usage,
      'UNEXPECTED_ARGUMENT',
    );
  }
}

export interface ParsedTaskCliArgs {
  readonly subcommand: TaskCliSubcommand | null;
  readonly autoDomain: string | null;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

function isKnownFlagToken(token: string): boolean {
  if (token === '--' || BOOLEAN_FLAGS.has(token) || VALUED_FLAGS.has(token)) {
    return true;
  }
  if (token.startsWith('--') && token.includes('=')) {
    const key = token.slice(0, token.indexOf('='));
    return VALUED_FLAGS.has(key) || BOOLEAN_FLAGS.has(key);
  }
  return false;
}

export function isTaskCliInvocation(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') return false;
    if (arg === '--home' || arg === '--host') {
      const next = args[i + 1];
      if (next !== undefined && !isKnownFlagToken(next)) {
        i += 1;
      }
      continue;
    }
    if (arg === '--json' || arg.startsWith('--home=') || arg.startsWith('--host=')) {
      continue;
    }
    if (arg.startsWith('-')) return false;
    return TASK_CLI_COMMANDS.has(arg as TaskCliSubcommand) || CAIRN_API_CLI_DOMAINS.has(arg);
  }
  return false;
}

export function parseTaskCliArgs(
  argv: readonly string[],
  extraDomains?: ReadonlySet<string>,
): ParsedTaskCliArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  let subcommand: TaskCliSubcommand | null = null;
  let autoDomain: string | null = null;

  const isAutoDomain = (token: string): boolean =>
    CAIRN_API_CLI_DOMAINS.has(token) || (extraDomains?.has(token) ?? false);

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i] ?? '';
    if (raw === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (raw.startsWith('--') && raw.includes('=')) {
      const eqIdx = raw.indexOf('=');
      const key = raw.slice(0, eqIdx);
      const value = raw.slice(eqIdx + 1);
      if (autoDomain === null && !VALUED_FLAGS.has(key)) {
        throw new TaskCliError(`Unknown option ${key}.`, TASK_CLI_EXIT.usage, 'UNKNOWN_OPTION');
      }
      flags.set(key, value);
      continue;
    }
    if (!raw.startsWith('-') || raw === '-') {
      if (subcommand === null && autoDomain === null) {
        if (TASK_CLI_COMMANDS.has(raw as TaskCliSubcommand)) {
          subcommand = raw as TaskCliSubcommand;
        } else if (isAutoDomain(raw)) {
          autoDomain = raw;
        } else {
          positional.push(raw);
        }
      } else {
        positional.push(raw);
      }
      continue;
    }
    if (BOOLEAN_FLAGS.has(raw)) {
      flags.set(raw, true);
      continue;
    }
    if (VALUED_FLAGS.has(raw)) {
      const value = argv[++i];
      if (value === undefined || isKnownFlagToken(value)) {
        throw new TaskCliError(`${raw} requires a value.`, TASK_CLI_EXIT.usage, 'MISSING_VALUE');
      }
      flags.set(raw, value);
      continue;
    }
    if (autoDomain !== null && raw.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        flags.set(raw, true);
      } else {
        flags.set(raw, next);
        i += 1;
      }
      continue;
    }
    throw new TaskCliError(`Unknown option ${raw}.`, TASK_CLI_EXIT.usage, 'UNKNOWN_OPTION');
  }

  return { subcommand, autoDomain, positional, flags };
}

export function flagStr(
  flags: ReadonlyMap<string, string | true>,
  name: string,
): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function flagBool(flags: ReadonlyMap<string, string | true>, ...names: string[]): boolean {
  return names.some((name) => flags.has(name));
}

export function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new TaskCliError(
      `${name} must be a positive integer.`,
      TASK_CLI_EXIT.usage,
      'INVALID_NUMBER',
    );
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TaskCliError(
      `${name} must be a positive integer.`,
      TASK_CLI_EXIT.usage,
      'INVALID_NUMBER',
    );
  }
  return value;
}

export function taskCliUsage(command: string): string {
  const prefix = `${command} [--home <path> | --host <target>]`;
  return [
    'Usage:',
    `  ${prefix} run [--model <id>] [--effort <level>] [--harness <name>] [--machine <id>] [--helper-policy inherit|none] [options] "<prompt>"`,
    `  ${prefix} ls [--all] [--section <name>] [--json]`,
    `  ${prefix} wait <taskId> [--timeout <ms>] [--output-schema <file|json>] [--json] [-q]`,
    `  ${prefix} logs <taskId> [--tail N] [-f] [--json]`,
    `  ${prefix} attach <taskId> [--json]`,
    `  ${prefix} send <taskId> "<follow-up>" [--json]`,
    `  ${prefix} stop <taskId> [--json]`,
    `  ${prefix} stop --chat [--thread <id> | --project <id>] [--json]`,
    `  ${prefix} steer <messageId> [--thread <id> | --project <id>] [--json]`,
    `  ${prefix} cancel <taskId> [--json]`,
    `  ${prefix} retry <taskId> [--json]`,
    `  ${prefix} archive <taskId> [--json]`,
    `  ${prefix} questions [--task <id>] [--json]`,
    `  ${prefix} answer <requestId> "<text>" [--json]`,
    `  ${prefix} approve <requestId> [--json]`,
    `  ${prefix} decline <requestId> [--json]`,
    `  ${prefix} artifacts <taskId> [--json]`,
    `  ${prefix} helpers <taskId> [--json]`,
    `  ${prefix} pr <taskId> [--json]`,
    `  ${prefix} chat [--project <id> | --thread <id>] [--wait | --no-wait] [--timeout <ms>] [--poll-ms <ms>] [--json] "<message>" | -`,
    `  ${prefix} history [--thread <id> | --project <id>] [--limit N] [--json]`,
    `  ${prefix} memory ls [--project <id>] [--json]`,
    `  ${prefix} memory compaction <compactionId> [--thread <id> | --project <id>] [--json]`,
    `  ${prefix} api <METHOD> <PATH> [--data <json|@file|->] [--json]`,
    `  ${prefix} status [--json]`,
    `  ${prefix} open <dir> [--name <name>] [--json]`,
    '',
    `Auto-derived API domains (from @cairn/shared/client-api; run \`${command} <domain> --help\`):`,
    `  ${listCliApiDomains().join(', ')}`,
  ].join('\n');
}
