import { describe, expect, test } from 'vitest';
import {
  flagBool,
  flagStr,
  isTaskCliInvocation,
  parsePositiveInt,
  parseTaskCliArgs,
  taskCliUsage,
  validateTaskCliSubcommandFlags,
} from '../src/node/task-cli/args.js';
import { TASK_CLI_EXIT, TaskCliError } from '../src/node/task-cli/errors.js';

describe('isTaskCliInvocation', () => {
  test('recognizes task subcommands and leading global target flags', () => {
    expect(isTaskCliInvocation(['run', 'hello'])).toBe(true);
    expect(isTaskCliInvocation(['--host', '127.0.0.1:8787', 'ls'])).toBe(true);
    expect(isTaskCliInvocation(['--home', '/tmp/cairn', 'status'])).toBe(true);
    expect(isTaskCliInvocation(['--host=127.0.0.1:8787', 'wait', 't1'])).toBe(true);
    expect(isTaskCliInvocation(['--home=/tmp/cairn', 'logs', 't1'])).toBe(true);
    expect(isTaskCliInvocation(['--json', 'ls'])).toBe(true);
    expect(isTaskCliInvocation(['--home', '/tmp/cairn', '--json', 'status'])).toBe(true);
    expect(isTaskCliInvocation(['--json', 'skills', 'ls'])).toBe(true);
  });

  test('rejects empty args, double-dash stop, unknown flags, and non-task commands', () => {
    expect(isTaskCliInvocation([])).toBe(false);
    expect(isTaskCliInvocation(['--', 'run', 'hello'])).toBe(false);
    expect(isTaskCliInvocation(['--unknown', 'run'])).toBe(false);
    expect(isTaskCliInvocation(['token'])).toBe(false);
    expect(isTaskCliInvocation(['--host', '127.0.0.1:8787'])).toBe(false);
    expect(isTaskCliInvocation(['--json'])).toBe(false);
  });
});

describe('parseTaskCliArgs', () => {
  test('parses subcommand, valued flags, equals syntax, boolean flags, dash positional, and double-dash passthrough', () => {
    const parsed = parseTaskCliArgs([
      '--host=127.0.0.1:8787',
      '--workspace',
      'proj_1',
      'run',
      '--json',
      '-f',
      '-',
      '--',
      '--not-a-flag',
      'tail',
    ]);
    expect(parsed.subcommand).toBe('run');
    expect(flagStr(parsed.flags, '--host')).toBe('127.0.0.1:8787');
    expect(flagStr(parsed.flags, '--workspace')).toBe('proj_1');
    expect(flagStr(parsed.flags, '--json')).toBeUndefined();
    expect(flagBool(parsed.flags, '--json')).toBe(true);
    expect(flagBool(parsed.flags, '-f', '--follow')).toBe(true);
    expect(flagBool(parsed.flags, '--no-wait')).toBe(false);
    expect(parsed.positional).toEqual(['-', '--not-a-flag', 'tail']);
  });

  test('keeps subsequent command-like tokens as positional arguments', () => {
    const parsed = parseTaskCliArgs(['run', 'status', 'logs']);
    expect(parsed.subcommand).toBe('run');
    expect(parsed.positional).toEqual(['status', 'logs']);
  });

  test('throws usage error on unknown options and missing valued flag values', () => {
    expect(() => parseTaskCliArgs(['run', '--bogus=1'])).toThrow(TaskCliError);
    expect(() => parseTaskCliArgs(['run', '--bogus'])).toThrow(TaskCliError);
    try {
      parseTaskCliArgs(['run', '--workspace']);
      expect.unreachable('expected missing value error');
    } catch (err) {
      expect(err).toBeInstanceOf(TaskCliError);
      expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
      expect((err as TaskCliError).code).toBe('MISSING_VALUE');
    }
  });
});

describe('parsePositiveInt and taskCliUsage', () => {
  test('validates positive integers and rejects zero or non-digits', () => {
    expect(parsePositiveInt(undefined, '--limit')).toBeUndefined();
    expect(parsePositiveInt(' 42 ', '--limit')).toBe(42);
    expect(() => parsePositiveInt('0', '--limit')).toThrow(TaskCliError);
    expect(() => parsePositiveInt('-5', '--limit')).toThrow(TaskCliError);
    expect(() => parsePositiveInt('abc', '--limit')).toThrow(TaskCliError);
    expect(parsePositiveInt(String(Number.MAX_SAFE_INTEGER), '--timeout')).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    for (const raw of ['9007199254740992', '99999999999999999999999']) {
      try {
        parsePositiveInt(raw, '--timeout');
        expect.unreachable('expected unsafe integer error');
      } catch (err) {
        expect(err).toBeInstanceOf(TaskCliError);
        expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
        expect((err as TaskCliError).code).toBe('INVALID_NUMBER');
      }
    }
  });

  test('formats usage with command name', () => {
    expect(taskCliUsage('cairn')).toContain('cairn [--home <path> | --host <target>] run');
  });
});

describe('validateTaskCliSubcommandFlags', () => {
  test('accepts global flags and subcommand-specific flags', () => {
    const statusParsed = parseTaskCliArgs(['--home', '/tmp/cairn', '--json', 'status']);
    expect(statusParsed.subcommand).toBe('status');
    expect(() => validateTaskCliSubcommandFlags('status', statusParsed.flags)).not.toThrow();

    const lsParsed = parseTaskCliArgs(['ls', '--all', '--section', 'active', '--json']);
    expect(() => validateTaskCliSubcommandFlags('ls', lsParsed.flags)).not.toThrow();

    const runParsed = parseTaskCliArgs(['run', 'hello', '--harness', 'claude', '--wait']);
    expect(() => validateTaskCliSubcommandFlags('run', runParsed.flags)).not.toThrow();

    const apiParsed = parseTaskCliArgs(['api', 'tasks.list', '--data', '{}']);
    expect(() => validateTaskCliSubcommandFlags('api', apiParsed.flags)).not.toThrow();
  });

  test('rejects options belonging to other subcommands with UNKNOWN_OPTION', () => {
    const cases: Array<readonly [string[], 'ls' | 'status' | 'cancel' | 'run', string]> = [
      [['ls', '--harness', 'claude'], 'ls', '--harness'],
      [['status', '--all'], 'status', '--all'],
      [['cancel', 't1', '--timeout', '5'], 'cancel', '--timeout'],
      [['run', 'hello', '--tail', '10'], 'run', '--tail'],
    ];

    for (const [argv, subcommand, badFlag] of cases) {
      const parsed = parseTaskCliArgs(argv);
      try {
        validateTaskCliSubcommandFlags(subcommand, parsed.flags);
        expect.unreachable(`expected ${badFlag} to be rejected for ${subcommand}`);
      } catch (err) {
        expect(err).toBeInstanceOf(TaskCliError);
        expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
        expect((err as TaskCliError).code).toBe('UNKNOWN_OPTION');
        expect((err as TaskCliError).message).toContain(badFlag);
        expect((err as TaskCliError).message).toContain(subcommand);
      }
    }
  });
});
