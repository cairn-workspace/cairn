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
] as const);

export type TaskCliSubcommand =
  | 'run'
  | 'ls'
  | 'wait'
  | 'logs'
  | 'attach'
  | 'send'
  | 'status'
  | 'open';

const VALUED_FLAGS = new Set([
  '--home',
  '--host',
  '--harness',
  '--provider',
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
]);

const BOOLEAN_FLAGS = new Set([
  '--no-wait',
  '-q',
  '--quiet',
  '--json',
  '-f',
  '--follow',
  '--all',
  '-h',
  '--help',
]);

export interface ParsedTaskCliArgs {
  readonly subcommand: TaskCliSubcommand | null;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

export function isTaskCliInvocation(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') return false;
    if (arg === '--home' || arg === '--host') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--home=') || arg.startsWith('--host=')) {
      continue;
    }
    if (arg.startsWith('-')) return false;
    return TASK_CLI_COMMANDS.has(arg as TaskCliSubcommand);
  }
  return false;
}

export function parseTaskCliArgs(argv: readonly string[]): ParsedTaskCliArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  let subcommand: TaskCliSubcommand | null = null;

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
      if (!VALUED_FLAGS.has(key)) {
        throw new TaskCliError(`Unknown option ${key}.`, TASK_CLI_EXIT.usage, 'UNKNOWN_OPTION');
      }
      flags.set(key, value);
      continue;
    }
    if (!raw.startsWith('-') || raw === '-') {
      if (subcommand === null && TASK_CLI_COMMANDS.has(raw as TaskCliSubcommand)) {
        subcommand = raw as TaskCliSubcommand;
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
      if (value === undefined) {
        throw new TaskCliError(`${raw} requires a value.`, TASK_CLI_EXIT.usage, 'MISSING_VALUE');
      }
      flags.set(raw, value);
      continue;
    }
    throw new TaskCliError(`Unknown option ${raw}.`, TASK_CLI_EXIT.usage, 'UNKNOWN_OPTION');
  }

  return { subcommand, positional, flags };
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
  if (!Number.isFinite(value) || value <= 0) {
    throw new TaskCliError(
      `${name} must be a positive integer.`,
      TASK_CLI_EXIT.usage,
      'INVALID_NUMBER',
    );
  }
  return value;
}

export function taskCliUsage(command: string): string {
  return [
    'Usage:',
    `  ${command} [--home <path> | --host <target>] run [options] "<prompt>"`,
    `  ${command} [--home <path> | --host <target>] ls [--all] [--section <name>] [--json]`,
    `  ${command} [--home <path> | --host <target>] wait <taskId> [--timeout <ms>] [--output-schema <file|json>] [--json] [-q]`,
    `  ${command} [--home <path> | --host <target>] logs <taskId> [--tail N] [-f] [--json]`,
    `  ${command} [--home <path> | --host <target>] attach <taskId> [--json]`,
    `  ${command} [--home <path> | --host <target>] send <taskId> "<follow-up>" [--json]`,
    `  ${command} [--home <path> | --host <target>] status [--json]`,
    `  ${command} [--home <path> | --host <target>] open <dir> [--name <name>] [--json]`,
  ].join('\n');
}
