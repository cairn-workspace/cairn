import { readFileSync } from 'node:fs';
import { flagStr } from './args.js';
import {
  extractApiErrorMessage,
  requestTaskApiRaw,
  type TaskCliClientOptions,
  type TaskHttpMethod,
} from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import { readStreamText, type TaskCliIo } from './shared-types.js';

const ALLOWED_METHODS = new Set<TaskHttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

async function parseApiDataFlag(rawSpec: string | undefined, io: TaskCliIo): Promise<unknown> {
  if (rawSpec === undefined) return undefined;
  let rawText = rawSpec;
  if (rawSpec === '-') {
    if (io.stdin === undefined) {
      throw new TaskCliError(
        '--data - requires readable stdin.',
        TASK_CLI_EXIT.usage,
        'MISSING_STDIN',
      );
    }
    rawText = await readStreamText(io.stdin);
  } else if (rawSpec.startsWith('@')) {
    const filePath = rawSpec.slice(1);
    if (!filePath) {
      throw new TaskCliError(
        '--data @file requires a file path.',
        TASK_CLI_EXIT.usage,
        'INVALID_DATA_FILE',
      );
    }
    try {
      rawText = readFileSync(filePath, 'utf8');
    } catch (error) {
      throw new TaskCliError(
        `Failed to read --data file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        TASK_CLI_EXIT.usage,
        'INVALID_DATA_FILE',
      );
    }
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new TaskCliError('Invalid JSON passed to --data.', TASK_CLI_EXIT.usage, 'INVALID_JSON');
  }
}

export async function executeApiSubcommand(
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const rawMethod = positional[0];
  const rawPath = positional[1];
  if (!rawMethod || !rawPath) {
    throw new TaskCliError(
      'Usage: cairn api <METHOD> <PATH> [--data <json|@file|->] [--json]',
      TASK_CLI_EXIT.usage,
      'MISSING_API_ARGS',
    );
  }
  const method = rawMethod.toUpperCase() as TaskHttpMethod;
  if (!ALLOWED_METHODS.has(method)) {
    throw new TaskCliError(
      `Unsupported HTTP method ${rawMethod}. Allowed: GET, POST, PUT, PATCH, DELETE.`,
      TASK_CLI_EXIT.usage,
      'INVALID_METHOD',
    );
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    throw new TaskCliError(
      'API path must start with a single "/".',
      TASK_CLI_EXIT.usage,
      'INVALID_PATH',
    );
  }
  const rawData = flagStr(flags, '--data');
  if (method === 'GET' && rawData !== undefined) {
    throw new TaskCliError(
      '--data cannot be used with GET requests.',
      TASK_CLI_EXIT.usage,
      'INVALID_OPTION',
    );
  }
  const body = await parseApiDataFlag(rawData, io);
  const res = await requestTaskApiRaw(client, method, rawPath, body);
  if (res.status >= 200 && res.status < 300) {
    if (res.text.length > 0) {
      try {
        const parsed: unknown = JSON.parse(res.text);
        io.writeOut(`${JSON.stringify(parsed)}\n`);
      } catch {
        io.writeOut(res.text.endsWith('\n') ? res.text : `${res.text}\n`);
      }
    }
    return TASK_CLI_EXIT.done;
  }
  const message = extractApiErrorMessage(res.text, res.status);
  if (res.status === 401) {
    throw new TaskCliError(message, TASK_CLI_EXIT.unreachable, 'UNAUTHORIZED');
  }
  throw new TaskCliError(message, TASK_CLI_EXIT.failed, `HTTP_${res.status}`);
}
