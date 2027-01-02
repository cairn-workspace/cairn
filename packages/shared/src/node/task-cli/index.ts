import { type CairnApiOpDef, listCliApiDomains } from '../../protocol/client-api/index.js';
import {
  flagBool,
  flagStr,
  isTaskCliInvocation,
  parseTaskCliArgs,
  TASK_CLI_COMMANDS,
  taskCliUsage,
  validateTaskCliSubcommandFlags,
  validateTaskCliSubcommandPositionals,
} from './args.js';
import { executeAutoOpsSubcommand } from './auto-ops-command.js';
import { executeTaskSubcommand, type TaskCliIo } from './commands.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import { resolveTaskTarget } from './target.js';

export { isTaskCliInvocation, TASK_CLI_COMMANDS, type TaskCliIo };

export interface RunTaskCliOptions {
  readonly ops?: readonly CairnApiOpDef[];
}

function hasJsonFlagBeforeDoubleDash(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--json') return true;
  }
  return false;
}

export async function runTaskCliCommand(
  args: readonly string[],
  io: TaskCliIo,
  options?: RunTaskCliOptions,
): Promise<number> {
  let json = hasJsonFlagBeforeDoubleDash(args);
  try {
    const extraDomains = options?.ops ? new Set(listCliApiDomains(options.ops)) : undefined;
    const parsed = parseTaskCliArgs(args, extraDomains);
    json = flagBool(parsed.flags, '--json');
    const help = flagBool(parsed.flags, '--help', '-h');
    if (parsed.autoDomain !== null) {
      return await executeAutoOpsSubcommand(
        parsed.autoDomain,
        parsed.positional,
        parsed.flags,
        () => ({
          target: resolveTaskTarget({
            homeFlag: flagStr(parsed.flags, '--home'),
            hostFlag: flagStr(parsed.flags, '--host'),
            env: io.env,
          }),
          ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        }),
        io,
        options?.ops ? { ops: options.ops } : undefined,
      );
    }
    if (help || parsed.subcommand === null) {
      const usage = taskCliUsage(io.command);
      if (help) {
        io.writeOut(`${usage}\n`);
        return TASK_CLI_EXIT.done;
      }
      throw new TaskCliError(usage, TASK_CLI_EXIT.usage, 'USAGE');
    }
    validateTaskCliSubcommandFlags(parsed.subcommand, parsed.flags);
    validateTaskCliSubcommandPositionals(parsed.subcommand, parsed.positional, parsed.flags);
    const target = resolveTaskTarget({
      homeFlag: flagStr(parsed.flags, '--home'),
      hostFlag: flagStr(parsed.flags, '--host'),
      env: io.env,
    });
    return await executeTaskSubcommand(
      parsed.subcommand,
      parsed.positional,
      parsed.flags,
      target,
      io,
    );
  } catch (error) {
    const exitCode = error instanceof TaskCliError ? error.exitCode : TASK_CLI_EXIT.failed;
    const code = error instanceof TaskCliError ? error.code : 'TASK_CLI_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    const details = error instanceof TaskCliError ? error.details : undefined;
    if (json) {
      io.writeOut(
        `${JSON.stringify({
          ok: false,
          exitCode,
          code,
          error: message,
          ...(details !== undefined ? { details } : {}),
        })}\n`,
      );
    } else {
      io.writeErr(`${message}\n`);
    }
    return exitCode;
  }
}
