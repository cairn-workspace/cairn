import { buildHttpServer, buildStdioServer, parseEntryObject } from './mcp-paste-normalize.js';
import {
  type ParsedMcpPasteResult,
  PasteParseError,
  type PasteSourceFormat,
} from './mcp-paste-types.js';

export function parseCursorDeeplink(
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

export function parseCliOneLiner(
  tokens: string[],
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  let idx = 3;
  let transport: string | undefined;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const positional: string[] = [];
  let seenDoubleDash = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;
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

export function parseCurlCommand(
  tokens: string[],
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const headers: Record<string, string> = {};
  let target: string | undefined;
  let endOfOptions = false;

  for (let idx = 1; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok === undefined) break;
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
    const ch = raw[i];
    if (ch === undefined) break;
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

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (ch === undefined) break;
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
      while (j < out.length) {
        const lookahead = out[j];
        if (lookahead === undefined || !/\s/.test(lookahead)) break;
        j += 1;
      }
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned.trim();
}

export function parseJsonOrFragment(
  raw: string,
  secretValues?: Record<string, string>,
): ParsedMcpPasteResult {
  const stripped = stripJsoncCommentsAndTrailingCommas(raw);
  let parsed: unknown;
  let sourceFormat: PasteSourceFormat = 'json';

  try {
    parsed = JSON.parse(stripped);
  } catch {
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
    const primary = servers[0];
    if (primary === undefined) {
      throw new PasteParseError('MCP JSON config is empty');
    }
    return { primary, servers };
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
  const primary = servers[0];
  if (primary === undefined) {
    throw new PasteParseError('MCP JSON config is empty');
  }
  return { primary, servers };
}
