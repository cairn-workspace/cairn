import { basename } from 'node:path';
import { assertNoControlChars, assertSafeStdioCommand } from './mcp-paste-shell.js';
import {
  type ParsedMcpServer,
  PasteParseError,
  type PasteSourceFormat,
} from './mcp-paste-types.js';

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

export function buildHttpServer(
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

export function buildStdioServer(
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

export function parseEntryObject(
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
