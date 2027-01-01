import { readFileSync } from 'node:fs';
import {
  CAIRN_API_OPS,
  type CairnApiOpDef,
  type CairnOpInput,
  type CairnParamSpec,
  findCliApiOp,
  invokeCairnApiOp,
  listCliApiOps,
} from '../../protocol/client-api/index.js';
import { flagBool, flagStr } from './args.js';
import { type TaskCliClientOptions, taskApiTransport } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import { readStreamText, resolveDefaultTeamId, type TaskCliIo } from './shared-types.js';

function isMissingRequiredParam(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.trim() === '');
}

function flagNameFor(key: string, spec: CairnParamSpec): string {
  if (spec.cliFlag) return `--${spec.cliFlag}`;
  const kebab = key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  return `--${kebab}`;
}

export function formatDomainHelp(
  command: string,
  domain: string,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): string {
  const domainOps = listCliApiOps(ops).filter((op) => op.domain === domain);
  const lines = [`Usage: ${command} ${domain} <action> [options]`, '', 'Actions:'];
  for (const op of domainOps) {
    lines.push(`  ${op.action.padEnd(18)} ${op.summary} (${op.method} ${op.routeTemplate})`);
  }
  lines.push('', `Run \`${command} ${domain} <action> --help\` for action options.`);
  return lines.join('\n');
}

export function formatOpHelp(command: string, op: CairnApiOpDef): string {
  const lines = [
    `${op.id}: ${op.summary}`,
    `Route: ${op.method} ${op.routeTemplate}`,
    '',
    `Usage: ${command} ${op.domain} ${op.action} [options]`,
  ];
  const entries = Object.entries(op.params);
  if (entries.length > 0) {
    lines.push('', 'Options:');
    for (const [key, spec] of entries) {
      const flag = flagNameFor(key, spec);
      const reqTag = spec.required && !spec.autoTeamId ? ' (required)' : '';
      const autoTag = spec.autoTeamId ? ' (auto-resolved if omitted)' : '';
      lines.push(`  ${flag} <${spec.type}>${reqTag}${autoTag}  ${spec.description}`);
    }
  }
  lines.push('  --data <json|@file|->  Provide JSON body/input payload');
  lines.push('  --json                 Print raw JSON response');
  return lines.join('\n');
}

function coerceParamValue(raw: string | true, spec: CairnParamSpec, flag: string): unknown {
  if (spec.type === 'boolean') {
    if (raw === true) return true;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new TaskCliError(
      `${flag} must be a boolean (true|false).`,
      TASK_CLI_EXIT.usage,
      'INVALID_OPTION',
    );
  }
  if (raw === true) {
    throw new TaskCliError(`${flag} requires a value.`, TASK_CLI_EXIT.usage, 'MISSING_VALUE');
  }
  if (spec.type === 'number') {
    const parsed = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(parsed)) {
      throw new TaskCliError(`${flag} must be a number.`, TASK_CLI_EXIT.usage, 'INVALID_NUMBER');
    }
    return parsed;
  }
  if (spec.type === 'json') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new TaskCliError(
        `Invalid JSON passed to ${flag}.`,
        TASK_CLI_EXIT.usage,
        'INVALID_JSON',
      );
    }
  }
  return raw;
}

async function parseBulkDataFlag(rawSpec: string | undefined, io: TaskCliIo): Promise<unknown> {
  if (rawSpec === undefined) return undefined;
  let text = rawSpec;
  if (rawSpec === '-') {
    if (io.stdin === undefined) {
      throw new TaskCliError(
        '--data - requires readable stdin.',
        TASK_CLI_EXIT.usage,
        'MISSING_STDIN',
      );
    }
    text = await readStreamText(io.stdin);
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
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      throw new TaskCliError(
        `Failed to read --data file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        TASK_CLI_EXIT.usage,
        'INVALID_DATA_FILE',
      );
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new TaskCliError('Invalid JSON passed to --data.', TASK_CLI_EXIT.usage, 'INVALID_JSON');
  }
}

export interface AutoOpsCommandOptions {
  readonly ops?: readonly CairnApiOpDef[];
  readonly resolveTeamId?: (client: TaskCliClientOptions) => Promise<string>;
}

export async function executeAutoOpsSubcommand(
  domain: string,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  clientOrResolve: TaskCliClientOptions | (() => TaskCliClientOptions),
  io: TaskCliIo,
  options: AutoOpsCommandOptions = {},
): Promise<number> {
  const ops = options.ops ?? CAIRN_API_OPS;
  const resolveTeam = options.resolveTeamId ?? resolveDefaultTeamId;
  const action = positional[0];
  const help = flagBool(flags, '--help', '-h');

  if (!action || (help && !findCliApiOp(domain, action, ops))) {
    const domainHelp = formatDomainHelp(io.command, domain, ops);
    if (!action && !help) {
      throw new TaskCliError(domainHelp, TASK_CLI_EXIT.usage, 'MISSING_ACTION');
    }
    io.writeOut(`${domainHelp}\n`);
    return TASK_CLI_EXIT.done;
  }

  const op = findCliApiOp(domain, action, ops);
  if (!op) {
    throw new TaskCliError(
      `Unknown action "${action}" for domain "${domain}".\n${formatDomainHelp(io.command, domain, ops)}`,
      TASK_CLI_EXIT.usage,
      'UNKNOWN_ACTION',
    );
  }

  if (help) {
    io.writeOut(`${formatOpHelp(io.command, op)}\n`);
    return TASK_CLI_EXIT.done;
  }

  if (positional.length > 1) {
    throw new TaskCliError(
      `Unexpected argument ${positional[1]} for ${domain} ${action}.\n${formatOpHelp(io.command, op)}`,
      TASK_CLI_EXIT.usage,
      'UNEXPECTED_ARGUMENT',
    );
  }

  const knownFlags = new Set(['--home', '--host', '--json', '--data', '-h', '--help']);
  const flagToParam = new Map<string, readonly [string, CairnParamSpec]>();
  for (const [key, spec] of Object.entries(op.params)) {
    const flag = flagNameFor(key, spec);
    knownFlags.add(flag);
    flagToParam.set(flag, [key, spec]);
  }
  for (const flag of flags.keys()) {
    if (!knownFlags.has(flag)) {
      throw new TaskCliError(
        `Unknown option ${flag} for ${domain} ${action}.\n${formatOpHelp(io.command, op)}`,
        TASK_CLI_EXIT.usage,
        'UNKNOWN_OPTION',
      );
    }
  }

  const bulkData = await parseBulkDataFlag(flagStr(flags, '--data'), io);
  const input: CairnOpInput = {};
  if (bulkData !== undefined) {
    if (bulkData === null || typeof bulkData !== 'object' || Array.isArray(bulkData)) {
      throw new TaskCliError('--data must be a JSON object.', TASK_CLI_EXIT.usage, 'INVALID_JSON');
    }
    Object.assign(input, bulkData as Record<string, unknown>);
    if ('body' in op.params && !('body' in input)) {
      input.body = bulkData;
    }
  }

  for (const [flag, [key, spec]] of flagToParam.entries()) {
    if (!flags.has(flag)) continue;
    const raw = flags.get(flag);
    if (raw === undefined) continue;
    input[key] = coerceParamValue(raw, spec, flag);
  }

  for (const [key, spec] of Object.entries(op.params)) {
    if (spec.required && !spec.autoTeamId && isMissingRequiredParam(input[key])) {
      const flag = flagNameFor(key, spec);
      throw new TaskCliError(
        `Missing required option ${flag} for ${domain} ${action}.\n${formatOpHelp(io.command, op)}`,
        TASK_CLI_EXIT.usage,
        'MISSING_REQUIRED_OPTION',
      );
    }
  }

  const client = typeof clientOrResolve === 'function' ? clientOrResolve() : clientOrResolve;

  for (const [key, spec] of Object.entries(op.params)) {
    if (spec.autoTeamId && isMissingRequiredParam(input[key])) {
      input[key] = await resolveTeam(client);
    }
    if (spec.required && isMissingRequiredParam(input[key])) {
      const flag = flagNameFor(key, spec);
      throw new TaskCliError(
        `Missing required option ${flag} for ${domain} ${action}.\n${formatOpHelp(io.command, op)}`,
        TASK_CLI_EXIT.usage,
        'MISSING_REQUIRED_OPTION',
      );
    }
  }

  const result = await invokeCairnApiOp(taskApiTransport(client), op, input);
  if (result === undefined) {
    if (flagBool(flags, '--json')) {
      io.writeOut(`${JSON.stringify({ ok: true })}\n`);
    } else {
      io.writeOut('ok\n');
    }
  } else {
    io.writeOut(`${JSON.stringify(result)}\n`);
  }
  return TASK_CLI_EXIT.done;
}
