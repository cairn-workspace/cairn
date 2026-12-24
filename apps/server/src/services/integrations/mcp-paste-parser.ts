import {
  parseCliOneLiner,
  parseCurlCommand,
  parseCursorDeeplink,
  parseJsonOrFragment,
} from './mcp-paste-formats.js';
import { buildHttpServer, buildStdioServer } from './mcp-paste-normalize.js';
import { isStdioLaunchProgram, tokenizeShellCommand } from './mcp-paste-shell.js';
import {
  type ParsedMcpPasteResult,
  type ParsedMcpPasteWithSecretValues,
  PasteParseError,
} from './mcp-paste-types.js';

export { assertSafeStdioCommand } from './mcp-paste-shell.js';
export type {
  KillProcessTreeFn,
  ParsedMcpPasteResult,
  ParsedMcpPasteWithSecretValues,
  ParsedMcpServer,
  PasteProbeOptions,
  PasteProbeResult,
  PasteSourceFormat,
} from './mcp-paste-types.js';
export {
  defaultKillProcessTree,
  MCP_PASTE_PROBE_TIMEOUT_MS,
} from './mcp-paste-types.js';

function parseMcpPasteInternal(
  rawInput: string,
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const trimmed = rawInput.trim();
  if (trimmed === '') {
    throw new PasteParseError('paste input cannot be empty');
  }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    const server = buildHttpServer('url', '', trimmed, undefined, secretValues);
    return { primary: server, servers: [server] };
  }

  if (/^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/i.test(trimmed)) {
    return parseCursorDeeplink(trimmed, secretValues);
  }

  if (
    trimmed.startsWith('{') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    /^"[^"]+"\s*:/.test(trimmed)
  ) {
    return parseJsonOrFragment(trimmed, secretValues);
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (tokens[0] === 'curl') {
    return parseCurlCommand(tokens, secretValues);
  }
  if (
    tokens.length >= 3 &&
    (tokens[0] === 'claude' || tokens[0] === 'codex' || tokens[0] === 'gemini') &&
    tokens[1] === 'mcp' &&
    tokens[2] === 'add'
  ) {
    return parseCliOneLiner(tokens, secretValues);
  }

  const env: Record<string, string> = {};
  let cmdIdx = 0;
  while (cmdIdx < tokens.length) {
    const pair = tokens[cmdIdx];
    if (pair === undefined || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(pair)) break;
    const eq = pair.indexOf('=');
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
    cmdIdx += 1;
  }
  const cmdToken = tokens[cmdIdx];
  if (cmdToken !== undefined && isStdioLaunchProgram(cmdToken)) {
    const server = buildStdioServer(
      'direct-command',
      '',
      cmdToken,
      tokens.slice(cmdIdx + 1),
      Object.keys(env).length > 0 ? env : undefined,
      secretValues,
    );
    return { primary: server, servers: [server] };
  }

  return parseJsonOrFragment(trimmed, secretValues);
}

export function parseMcpPaste(rawInput: string): ParsedMcpPasteResult {
  return parseMcpPasteInternal(rawInput);
}

export function parseMcpPasteWithSecretValues(rawInput: string): ParsedMcpPasteWithSecretValues {
  const secretValues: Record<string, string> = {};
  return { parsed: parseMcpPasteInternal(rawInput, secretValues), secretValues };
}
