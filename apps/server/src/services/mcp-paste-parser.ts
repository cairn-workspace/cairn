import { type ChildProcess, spawn } from 'node:child_process';
import { basename } from 'node:path';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { McpConnectorTool } from '@cairn/shared';
import { HttpError } from '../lib/errors.js';

export const MCP_PASTE_PROBE_TIMEOUT_MS = 8_000;

export type PasteSourceFormat =
  | 'url'
  | 'cursor-deeplink'
  | 'cli'
  | 'curl'
  | 'direct-command'
  | 'json'
  | 'json-fragment';

export interface ParsedMcpServer {
  kind: 'http' | 'stdio';
  sourceFormat: PasteSourceFormat;
  name: string;
  slug: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  requiredSecrets: string[];
}

export interface ParsedMcpPasteResult {
  primary: ParsedMcpServer;
  servers: ParsedMcpServer[];
}

export interface ParsedMcpPasteWithSecretValues {
  parsed: ParsedMcpPasteResult;
  secretValues: Record<string, string>;
}

export type PasteProbeResult =
  | {
      status: 'connected';
      toolCount: number;
      tools: McpConnectorTool[];
      message: string;
    }
  | {
      status: 'needs_reauth';
      httpStatus: 401 | 403;
      message: string;
    }
  | {
      status: 'error';
      statusReason: string;
      message: string;
    };

export class PasteParseError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'PasteParseError';
  }
}

const DIRECT_COMMAND_EXECUTABLES = new Set([
  'npx',
  'uvx',
  'docker',
  'node',
  'python',
  'python3',
  'bunx',
  'pnpm',
]);

const FORBIDDEN_SHELL_EXECUTABLES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'ash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'eval',
  'exec',
  'osascript',
]);

const FORBIDDEN_SHELL_FLAGS = new Set(['-c', '/c', '-command', '--command']);

// Inline-code flags of the allowed interpreters (node -e, python -c, ...): they turn a
// pasted config into arbitrary code execution on the server.
const FORBIDDEN_INLINE_EXEC_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep']);

function executableKey(command: string): string {
  return basename(command)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
}

// Layer 1: Reject ASCII control chars, NUL bytes, and raw newlines.
function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0 && code <= 8) || (code >= 10 && code <= 31) || code === 127) {
      return true;
    }
  }
  return false;
}

// Layer 2: Unquoted shell operators & command substitution patterns.
const UNQUOTED_SHELL_META_RE = /[;&|`<>]/;
const COMMAND_SUBST_RE = /\$\(|`/;

function assertNoControlChars(text: string, label: string): void {
  if (hasControlChars(text)) {
    throw new PasteParseError(`${label} contains forbidden control characters or newlines`);
  }
}

function normalizeLineContinuations(raw: string): string {
  return raw.replace(/\\\r?\n/g, ' ').trim();
}

/**
 * Layer 1-3: Strict POSIX-like shell tokenizer that rejects control chars,
 * command substitution (`$(...)` / backticks), and unquoted shell metacharacters.
 */
export function tokenizeShellCommand(rawInput: string): string[] {
  const input = normalizeLineContinuations(rawInput);
  assertNoControlChars(input, 'command');
  if (input === '') {
    throw new PasteParseError('command cannot be empty');
  }

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '`') {
        throw new PasteParseError('command contains forbidden backtick command substitution');
      }
      if (ch === '$' && input[i + 1] === '(') {
        throw new PasteParseError('command contains forbidden $() command substitution');
      }
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) {
          throw new PasteParseError('unterminated escape in double-quoted string');
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    // Unquoted state
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      throw new PasteParseError('command contains forbidden $() command substitution');
    }
    if (UNQUOTED_SHELL_META_RE.test(ch)) {
      throw new PasteParseError(`command contains forbidden shell metacharacter "${ch}"`);
    }
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        throw new PasteParseError('trailing backslash in command');
      }
      current += next;
      i += 1;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw new PasteParseError('unterminated quote in command');
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Layer 1-4: Validates a stdio command and its arguments against control chars,
 * shell metacharacters, command substitution, and forbidden shell wrappers.
 */
export function assertSafeStdioCommand(
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  const trimmedCmd = command.trim();
  if (trimmedCmd === '') {
    throw new PasteParseError('stdio command cannot be empty');
  }
  assertNoControlChars(trimmedCmd, 'command');
  if (COMMAND_SUBST_RE.test(trimmedCmd) || UNQUOTED_SHELL_META_RE.test(trimmedCmd)) {
    throw new PasteParseError('stdio command contains forbidden shell metacharacters');
  }

  const exe = basename(trimmedCmd).toLowerCase();
  if (FORBIDDEN_SHELL_EXECUTABLES.has(exe)) {
    throw new PasteParseError(`shell wrapper "${exe}" is not allowed`);
  }
  if (!DIRECT_COMMAND_EXECUTABLES.has(executableKey(trimmedCmd))) {
    throw new PasteParseError(`stdio command "${exe}" is not an allowed launcher`);
  }

  const cleanArgs: string[] = [];
  for (const arg of args) {
    assertNoControlChars(arg, 'command argument');
    if (COMMAND_SUBST_RE.test(arg)) {
      throw new PasteParseError('command argument contains forbidden command substitution');
    }
    if (FORBIDDEN_SHELL_FLAGS.has(arg.toLowerCase())) {
      throw new PasteParseError(`shell execution flag "${arg}" is not allowed`);
    }
    const flag = arg.toLowerCase().split('=')[0] ?? '';
    if (FORBIDDEN_INLINE_EXEC_FLAGS.has(flag)) {
      throw new PasteParseError(`inline code flag "${arg}" is not allowed`);
    }
    cleanArgs.push(arg);
  }

  return { command: trimmedCmd, args: cleanArgs };
}

function slugifyName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'mcp-server' : slug;
}

function deriveNameFromUrl(url: URL): string {
  const host = url.hostname.replace(/^mcp\./i, '').replace(/^api\./i, '');
  const first = host.split('.')[0] ?? 'mcp-server';
  return first === '' ? 'mcp-server' : first;
}

function deriveNameFromCommand(command: string, args: readonly string[]): string {
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    const cleaned = arg.replace(/^@[^/]+\//, '').replace(/^(mcp-server-|server-)/, '');
    const stem = basename(cleaned).replace(/\.(js|mjs|cjs|ts|py)$/i, '');
    if (stem !== '' && stem !== 'y') return stem;
  }
  return basename(command);
}

const VAR_SLOT_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

function collectVarSlots(text: string, out: Set<string>): boolean {
  let found = false;
  for (const match of text.matchAll(VAR_SLOT_RE)) {
    const name = match[1] ?? match[2];
    if (name !== undefined && name !== '') {
      out.add(name);
      found = true;
    }
  }
  return found;
}

function normalizeEnvMap(
  rawEnv: Record<string, string> | undefined,
  requiredSecrets: Set<string>,
  secretValues?: Record<string, string>,
): Record<string, string> | undefined {
  if (rawEnv === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    assertNoControlChars(key, 'env key');
    assertNoControlChars(value, `env value for ${key}`);
    const hasVar = collectVarSlots(value, requiredSecrets);
    if (hasVar) {
      out[key] = value;
    } else if (value.trim() === '') {
      requiredSecrets.add(key);
      out[key] = `\${${key}}`;
    } else {
      // Never store raw secret values in parsed config: replace literal secret with slot.
      requiredSecrets.add(key);
      if (secretValues !== undefined) secretValues[key] = value;
      out[key] = `\${${key}}`;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
]);

function normalizeHeadersMap(
  rawHeaders: Record<string, string> | undefined,
  requiredSecrets: Set<string>,
  secretValues?: Record<string, string>,
): Record<string, string> | undefined {
  if (rawHeaders === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    assertNoControlChars(key, 'header name');
    assertNoControlChars(value, `header value for ${key}`);
    const hasVar = collectVarSlots(value, requiredSecrets);
    if (hasVar) {
      out[key] = value;
    } else if (SENSITIVE_HEADER_KEYS.has(key.toLowerCase())) {
      const slotName = key
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const slot = slotName === 'AUTHORIZATION' ? 'MCP_API_KEY' : slotName;
      requiredSecrets.add(slot);
      const bearer = /^bearer\s+(.+)$/i.exec(value);
      if (secretValues !== undefined) secretValues[slot] = bearer?.[1] ?? value;
      out[key] = bearer === null ? `\${${slot}}` : `Bearer \${${slot}}`;
    } else {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'access_token',
  'auth',
]);

function sanitizeParsedUrl(rawUrl: string, requiredSecrets: Set<string>): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PasteParseError('invalid MCP server URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PasteParseError('MCP server URL must use http or https');
  }
  collectVarSlots(rawUrl, requiredSecrets);
  if (url.username !== '' || url.password !== '') {
    requiredSecrets.add('MCP_URL_CREDENTIAL');
    url.username = '';
    url.password = '';
  }
  for (const [key, val] of [...url.searchParams.entries()]) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      const hasVar = collectVarSlots(val, requiredSecrets);
      if (!hasVar) {
        requiredSecrets.add(key.toUpperCase().replace(/[^A-Z0-9]+/g, '_'));
      }
      url.searchParams.delete(key);
    }
  }
  return url;
}

function buildHttpServer(
  sourceFormat: PasteSourceFormat,
  name: string,
  rawUrl: string,
  rawHeaders?: Record<string, string>,
  secretValues?: Record<string, string>,
): ParsedMcpServer {
  const requiredSecrets = new Set<string>();
  const url = sanitizeParsedUrl(rawUrl, requiredSecrets);
  const headers = normalizeHeadersMap(rawHeaders, requiredSecrets, secretValues);
  const cleanName = name.trim() || deriveNameFromUrl(url);
  return {
    kind: 'http',
    sourceFormat,
    name: cleanName,
    slug: slugifyName(cleanName),
    url: url.toString(),
    ...(headers !== undefined ? { headers } : {}),
    requiredSecrets: [...requiredSecrets],
  };
}

function buildStdioServer(
  sourceFormat: PasteSourceFormat,
  name: string,
  command: string,
  args: readonly string[],
  rawEnv?: Record<string, string>,
  secretValues?: Record<string, string>,
): ParsedMcpServer {
  const safe = assertSafeStdioCommand(command, args);
  const requiredSecrets = new Set<string>();
  for (const arg of safe.args) {
    collectVarSlots(arg, requiredSecrets);
  }
  const env = normalizeEnvMap(rawEnv, requiredSecrets, secretValues);
  const cleanName = name.trim() || deriveNameFromCommand(safe.command, safe.args);
  return {
    kind: 'stdio',
    sourceFormat,
    name: cleanName,
    slug: slugifyName(cleanName),
    command: safe.command,
    args: safe.args,
    ...(env !== undefined ? { env } : {}),
    requiredSecrets: [...requiredSecrets],
  };
}

function parseEntryObject(
  sourceFormat: PasteSourceFormat,
  name: string,
  entry: unknown,
  secretValues?: Record<string, string>,
): ParsedMcpServer {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new PasteParseError(`invalid MCP server config for "${name}"`);
  }
  const obj = entry as Record<string, unknown>;
  const rawUrl =
    typeof obj.url === 'string'
      ? obj.url
      : typeof obj.serverUrl === 'string'
        ? obj.serverUrl
        : undefined;
  const rawCommand = typeof obj.command === 'string' ? obj.command : undefined;

  if (rawUrl !== undefined) {
    const headers = isStringRecord(obj.headers) ? obj.headers : undefined;
    return buildHttpServer(sourceFormat, name, rawUrl, headers, secretValues);
  }
  if (rawCommand !== undefined) {
    const args = Array.isArray(obj.args)
      ? obj.args.map((a) => {
          if (typeof a !== 'string') throw new PasteParseError('stdio args must be strings');
          return a;
        })
      : [];
    const env = isStringRecord(obj.env) ? obj.env : undefined;
    return buildStdioServer(sourceFormat, name, rawCommand, args, env, secretValues);
  }
  throw new PasteParseError(`MCP config "${name}" must specify either "url" or "command"`);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === 'string');
}

function parseCursorDeeplink(
  raw: string,
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PasteParseError('invalid cursor deeplink URL');
  }
  const name = url.searchParams.get('name') ?? '';
  const encodedConfig = url.searchParams.get('config');
  if (encodedConfig === null || encodedConfig.trim() === '') {
    throw new PasteParseError('cursor deeplink is missing config parameter');
  }
  let decodedJson: string;
  try {
    const normalized = encodedConfig.replace(/-/g, '+').replace(/_/g, '/');
    decodedJson = Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    throw new PasteParseError('cursor deeplink config is not valid base64');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedJson);
  } catch {
    throw new PasteParseError('cursor deeplink config is not valid JSON');
  }
  const server = parseEntryObject('cursor-deeplink', name, parsed, secretValues);
  return { primary: server, servers: [server] };
}

function parseCliOneLiner(
  tokens: string[],
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  // Expected: (claude|codex|gemini) mcp add [flags...] <name> <url | command...>
  let idx = 3;
  let transport: string | undefined;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const positional: string[] = [];
  let seenDoubleDash = false;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!seenDoubleDash && tok === '--') {
      seenDoubleDash = true;
      idx += 1;
      continue;
    }
    const targetIsHttp =
      transport === 'http' ||
      transport === 'sse' ||
      (positional[1] !== undefined && /^https?:\/\//i.test(positional[1]));
    const parseCliFlag =
      !seenDoubleDash && tok.startsWith('-') && (positional.length < 2 || targetIsHttp);
    if (parseCliFlag) {
      if (tok === '--transport' || tok === '-t') {
        transport = tokens[idx + 1];
        if (transport === undefined) throw new PasteParseError(`missing value for ${tok}`);
        idx += 2;
        continue;
      }
      if (tok.startsWith('--transport=')) {
        transport = tok.slice('--transport='.length);
        idx += 1;
        continue;
      }
      if (tok === '--scope' || tok === '-s') {
        if (tokens[idx + 1] === undefined) throw new PasteParseError(`missing value for ${tok}`);
        idx += 2;
        continue;
      }
      if (tok.startsWith('--scope=')) {
        idx += 1;
        continue;
      }
      if (tok === '-e' || tok === '--env') {
        const pair = tokens[idx + 1];
        if (pair === undefined) throw new PasteParseError(`missing value for ${tok}`);
        const eq = pair.indexOf('=');
        if (eq === -1) {
          env[pair] = `\${${pair}}`;
        } else {
          env[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
        idx += 2;
        continue;
      }
      if (tok === '-H' || tok === '--header') {
        const hdr = tokens[idx + 1];
        if (hdr === undefined) throw new PasteParseError(`missing value for ${tok}`);
        const colon = hdr.indexOf(':');
        if (colon === -1) throw new PasteParseError(`invalid header "${hdr}"`);
        headers[hdr.slice(0, colon).trim()] = hdr.slice(colon + 1).trim();
        idx += 2;
        continue;
      }
    }
    positional.push(tok);
    idx += 1;
  }

  const name = positional[0];
  const target = positional[1];
  if (name === undefined || target === undefined) {
    throw new PasteParseError('CLI mcp add command must include <name> and <url|command>');
  }

  const isHttp = transport === 'http' || transport === 'sse' || /^https?:\/\//i.test(target);

  const server = isHttp
    ? buildHttpServer(
        'cli',
        name,
        target,
        Object.keys(headers).length > 0 ? headers : undefined,
        secretValues,
      )
    : buildStdioServer(
        'cli',
        name,
        target,
        positional.slice(2),
        Object.keys(env).length > 0 ? env : undefined,
        secretValues,
      );
  return { primary: server, servers: [server] };
}

function headerPair(raw: string): [string, string] {
  const colon = raw.indexOf(':');
  if (colon === -1) throw new PasteParseError(`invalid header "${raw}"`);
  return [raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()];
}

const CURL_VALUE_FLAGS = new Set([
  '-X',
  '--request',
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-ascii',
  '--json',
  '-A',
  '--user-agent',
  '-e',
  '--referer',
  '-o',
  '--output',
  '-u',
  '--user',
  '--connect-timeout',
  '--max-time',
  '--cacert',
  '--cert',
  '--key',
  '--proxy',
  '--resolve',
]);

function parseCurlCommand(
  tokens: string[],
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const headers: Record<string, string> = {};
  let target: string | undefined;
  let endOfOptions = false;

  for (let idx = 1; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (tok === '-H' || tok === '--header')) {
      const raw = tokens[idx + 1];
      if (raw === undefined) throw new PasteParseError(`missing value for ${tok}`);
      const [name, value] = headerPair(raw);
      headers[name] = value;
      idx += 1;
      continue;
    }
    if (!endOfOptions && tok.startsWith('--header=')) {
      const [name, value] = headerPair(tok.slice('--header='.length));
      headers[name] = value;
      continue;
    }
    if (!endOfOptions && tok.startsWith('-H') && tok.length > 2) {
      const [name, value] = headerPair(tok.slice(2));
      headers[name] = value;
      continue;
    }
    if (!endOfOptions && CURL_VALUE_FLAGS.has(tok)) {
      idx += 1;
      continue;
    }
    if (!endOfOptions && tok.startsWith('-')) continue;
    if (/^https?:\/\/\S+$/i.test(tok) && target === undefined) {
      target = tok;
    }
  }

  if (target === undefined) {
    throw new PasteParseError('curl command must include an http(s) MCP server URL');
  }
  const server = buildHttpServer(
    'curl',
    '',
    target,
    Object.keys(headers).length > 0 ? headers : undefined,
    secretValues,
  );
  return { primary: server, servers: [server] };
}

function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  // Strip trailing commas outside strings
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j += 1;
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned.trim();
}

function parseJsonOrFragment(
  raw: string,
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const stripped = stripJsoncCommentsAndTrailingCommas(raw);
  let parsed: unknown;
  let sourceFormat: PasteSourceFormat = 'json';

  try {
    parsed = JSON.parse(stripped);
  } catch {
    // Try headless fragment: `"name": { ... }`
    try {
      parsed = JSON.parse(`{${stripped}}`);
      sourceFormat = 'json-fragment';
    } catch {
      throw new PasteParseError('unrecognized MCP paste format');
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PasteParseError('MCP JSON config must be an object');
  }
  const obj = parsed as Record<string, unknown>;

  if (Object.hasOwn(obj, 'mcpServers')) {
    const serversObj = obj.mcpServers;
    if (typeof serversObj !== 'object' || serversObj === null || Array.isArray(serversObj)) {
      throw new PasteParseError('mcpServers must be an object');
    }
    const entries = Object.entries(serversObj as Record<string, unknown>);
    if (entries.length === 0) {
      throw new PasteParseError('mcpServers contains no entries');
    }
    const extracted: Record<string, string>[] = [];
    const servers = entries.map(([name, cfg]) => {
      const values: Record<string, string> = {};
      const server = parseEntryObject(sourceFormat, name, cfg, values);
      extracted.push(values);
      return server;
    });
    if (secretValues !== undefined) Object.assign(secretValues, extracted[0] ?? {});
    return { primary: servers[0]!, servers };
  }

  if (
    Object.hasOwn(obj, 'command') ||
    Object.hasOwn(obj, 'url') ||
    Object.hasOwn(obj, 'serverUrl')
  ) {
    const name = typeof obj.name === 'string' ? obj.name : '';
    const server = parseEntryObject(sourceFormat, name, obj, secretValues);
    return { primary: server, servers: [server] };
  }

  // Headless or named map `{ "linear": { "command": ... } }`
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    throw new PasteParseError('MCP JSON config is empty');
  }
  const extracted: Record<string, string>[] = [];
  const servers = entries.map(([name, cfg]) => {
    const values: Record<string, string> = {};
    const server = parseEntryObject(sourceFormat, name, cfg, values);
    extracted.push(values);
    return server;
  });
  if (secretValues !== undefined) Object.assign(secretValues, extracted[0] ?? {});
  return { primary: servers[0]!, servers };
}

/**
 * Universal single-box MCP paste waterfall sniffer:
 * (a) bare https:// / http:// URL
 * (b) cursor://anysphere.cursor-deeplink/mcp/install?...
 * (c) claude/codex/gemini mcp add CLI one-liners
 * (d) direct npx/uvx/docker/node/python commands
 * (e) full JSON / JSONC { mcpServers }, headless "name": { ... }, or bare { command/url }
 */
function parseMcpPasteInternal(
  rawInput: string,
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const trimmed = rawInput.trim();
  if (trimmed === '') {
    throw new PasteParseError('paste input cannot be empty');
  }

  // (a) Bare HTTP(S) URL
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    const server = buildHttpServer('url', '', trimmed, undefined, secretValues);
    return { primary: server, servers: [server] };
  }

  // (b) Cursor deeplink
  if (/^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/i.test(trimmed)) {
    return parseCursorDeeplink(trimmed, secretValues);
  }

  // (e) JSON / JSONC / headless fragment check before CLI tokenization
  if (
    trimmed.startsWith('{') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    /^"[^"]+"\s*:/.test(trimmed)
  ) {
    return parseJsonOrFragment(trimmed, secretValues);
  }

  // (c) & (d) CLI one-liners, curl snippets & direct commands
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

  // Extract leading KEY=VAL env assignments for direct commands
  const env: Record<string, string> = {};
  let cmdIdx = 0;
  while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
    const pair = tokens[cmdIdx]!;
    const eq = pair.indexOf('=');
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
    cmdIdx += 1;
  }
  const cmdToken = tokens[cmdIdx];
  if (cmdToken !== undefined && DIRECT_COMMAND_EXECUTABLES.has(executableKey(cmdToken))) {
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

  // Fallback: try JSONC / fragment in case of leading whitespace or unusual formatting
  return parseJsonOrFragment(trimmed, secretValues);
}

export function parseMcpPaste(rawInput: string): ParsedMcpPasteResult {
  return parseMcpPasteInternal(rawInput);
}

export function parseMcpPasteWithSecretValues(rawInput: string): ParsedMcpPasteWithSecretValues {
  const secretValues: Record<string, string> = {};
  return { parsed: parseMcpPasteInternal(rawInput, secretValues), secretValues };
}

// ---------------------------------------------------------------------------
// 8s Bounded Probe Handshake + 401/403 needs_reauth + Process-Tree Cleanup
// ---------------------------------------------------------------------------

export type KillProcessTreeFn = (pid: number) => void;

export interface PasteProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  killProcessTreeFn?: KillProcessTreeFn;
}

// The probe transport spawns the server as its own process-group leader (POSIX), so one
// SIGKILL to -pid reaches the server and every descendant, even ones reparented to init.
export function defaultKillProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      process.kill(pid, 'SIGKILL');
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Stdio client transport for the probe. Same wire format as the SDK's StdioClientTransport
 * (ReadBuffer/serializeMessage, default env) but the server is spawned `detached`, which the
 * SDK transport cannot do, so the whole tree can be killed as one process group.
 */
export class DetachedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | undefined;
  private readonly readBuffer = new ReadBuffer();

  constructor(
    private readonly params: { command: string; args: string[]; env?: Record<string, string> },
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.params.command, this.params.args, {
        env: { ...getDefaultEnvironment(), ...this.params.env },
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: process.platform === 'win32',
      });
      this.child = child;
      child.once('error', (err) => {
        reject(err);
        this.onerror?.(err);
      });
      child.once('spawn', () => resolve());
      child.once('close', () => {
        this.child = undefined;
        this.onclose?.();
      });
      child.stdin?.on('error', (err) => this.onerror?.(err));
      child.stdout?.on('error', (err) => this.onerror?.(err));
      child.stdout?.on('data', (chunk: Buffer) => {
        this.readBuffer.append(chunk);
        for (;;) {
          try {
            const message = this.readBuffer.readMessage();
            if (message === null) break;
            this.onmessage?.(message);
          } catch (err) {
            this.onerror?.(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve) => {
      const stdin = this.child?.stdin;
      if (!stdin) throw new Error('Not connected');
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', () => resolve());
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.readBuffer.clear();
    if (child?.pid !== undefined && child.exitCode === null) {
      defaultKillProcessTree(child.pid);
    }
  }
}
