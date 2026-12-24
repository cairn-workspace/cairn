export const TASK_CLI_EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  timeout: 3,
  schema: 4,
  unreachable: 5,
} as const;

export type TaskCliExitCode = (typeof TASK_CLI_EXIT)[keyof typeof TASK_CLI_EXIT];

export class TaskCliError extends Error {
  constructor(
    message: string,
    readonly exitCode: TaskCliExitCode,
    readonly code: string = 'TASK_CLI_ERROR',
    readonly details?: unknown,
  ) {
    super(message);
  }
}
