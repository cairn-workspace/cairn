import { DetachedStdioTransport } from '@cairn/oar-runtime/stdio-mcp-proxy';
import {
  BRAND,
  type McpConnectorStatus,
  type McpConnectorTool,
  redactText,
  registerSecretValues,
} from '@cairn/shared';
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { connectMcpHttpClient, extractMcpHttpStatus } from './mcp-http-transport.js';
import {
  assertSafeStdioCommand,
  defaultKillProcessTree,
  MCP_PASTE_PROBE_TIMEOUT_MS,
  type ParsedMcpPasteResult,
  type ParsedMcpServer,
  type PasteProbeOptions,
  type PasteProbeResult,
  parseMcpPasteWithSecretValues,
} from './mcp-paste-parser.js';
import type { McpHttpProtocol, McpProbeDiagnostics } from './mcp-paste-types.js';
import { brokerConnectorFetch, type McpConnectorDeps } from './mcp-servers-store.js';

const MAX_TOOL_PAGES = 10;
const STDERR_TAIL_MAX_LINES = 20;

export interface ProbeResult {
  status: Exclude<McpConnectorStatus, 'unchecked'>;
  statusReason: string | null;
  toolCount: number | null;
  tools: McpConnectorTool[] | null;
  detectedTransport?: McpHttpProtocol;
}

export function probeFailure(err: unknown): ProbeResult {
  const status = extractMcpHttpStatus(err);
  if (err instanceof UnauthorizedError || status === 401)
    return { status: 'needs_auth', statusReason: 'unauthorized', toolCount: null, tools: null };
  if (status === 403)
    return { status: 'needs_auth', statusReason: 'forbidden', toolCount: null, tools: null };
  if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout)
    return { status: 'error', statusReason: 'timeout', toolCount: null, tools: null };
  if (typeof status === 'number' && status > 0)
    return { status: 'error', statusReason: `http_${status}`, toolCount: null, tools: null };
  return { status: 'error', statusReason: 'unreachable', toolCount: null, tools: null };
}

function httpHintFor(statusReason: string, httpStatus: number | null): string {
  if (httpStatus === 401 || statusReason === 'unauthorized') {
    return 'Verify your API key, Bearer token, or re-authenticate via OAuth.';
  }
  if (httpStatus === 403 || statusReason === 'forbidden') {
    return 'Check API key scopes or workspace permissions for this MCP endpoint.';
  }
  if (httpStatus === 404 || httpStatus === 405) {
    return 'Endpoint rejected both Streamable HTTP and legacy SSE handshakes; verify the MCP URL path.';
  }
  if (statusReason === 'timeout') {
    return 'Server did not complete the MCP handshake in time; check network reachability and endpoint health.';
  }
  if (httpStatus !== null) {
    return `Upstream MCP server returned HTTP ${httpStatus}; check server logs and endpoint configuration.`;
  }
  return 'Unable to reach endpoint; verify the URL, DNS, and TLS configuration.';
}

function stdioMissingCommandHint(command: string): string {
  const base = command.toLowerCase();
  if (base === 'uvx' || base === 'uv') {
    return 'Install uv (https://docs.astral.sh/uv/) so uvx is available on PATH.';
  }
  if (base === 'npx' || base === 'node' || base === 'npm') {
    return 'Install Node.js so npx is available on PATH.';
  }
  return `Ensure "${command}" is installed and available on PATH.`;
}

function redactList(values: Readonly<Record<string, string>> | undefined): string[] {
  if (!values) return [];
  return Object.values(values).filter((v) => v.length > 0);
}

async function listAllTools(
  client: Client,
  options: { timeout?: number; signal?: AbortSignal },
): Promise<McpConnectorTool[]> {
  const tools: McpConnectorTool[] = [];
  const seenNames = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const result = await client.request(
      { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
      options,
    );
    for (const tool of result.tools) {
      if (seenNames.has(tool.name)) continue;
      seenNames.add(tool.name);
      tools.push(tool as McpConnectorTool);
    }
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return tools;
}

interface HttpProbeOutcome {
  result: ProbeResult;
  httpStatus?: number;
  message?: string;
}

async function probeHttpMcp(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeout: number,
): Promise<HttpProbeOutcome> {
  const deadline = AbortSignal.timeout(timeout);
  let client: Client | undefined;
  try {
    const connected = await connectMcpHttpClient({
      url,
      headers,
      fetchFn,
      timeoutMs: timeout,
      deadline,
      clientName: BRAND.cliCommandName,
    });
    client = connected.client;
    const tools = await listAllTools(client, { timeout });
    return {
      result: {
        status: 'connected',
        statusReason: null,
        toolCount: tools.length,
        tools,
        detectedTransport: connected.protocol,
      },
    };
  } catch (err) {
    const result: ProbeResult = deadline.aborted
      ? { status: 'error', statusReason: 'timeout', toolCount: null, tools: null }
      : probeFailure(err);
    const status = extractMcpHttpStatus(err);
    return {
      result,
      ...(err instanceof UnauthorizedError || status === 401
        ? { httpStatus: 401 }
        : typeof status === 'number' && status > 0
          ? { httpStatus: status }
          : {}),
      ...(err instanceof Error ? { message: err.message } : {}),
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function probeMcpServer(
  deps: McpConnectorDeps,
  url: string,
  headers: Record<string, string>,
): Promise<ProbeResult> {
  const outcome = await probeHttpMcp(
    brokerConnectorFetch(deps),
    url,
    headers,
    deps.checkTimeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS,
  );
  return outcome.result;
}

function makeHttpDiagnostics(
  statusReason: string,
  httpStatus: number | null,
  endpoint: string | null,
  secrets: readonly string[],
): McpProbeDiagnostics {
  return {
    statusReason,
    httpStatus,
    endpoint: endpoint === null ? null : redactText(endpoint, secrets),
    stderrTail: null,
    hint: httpHintFor(statusReason, httpStatus),
  };
}

async function probePasteHttpTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  const secrets = redactList(target.headers);
  if (target.url === undefined) {
    return {
      status: 'error',
      statusReason: 'invalid_url',
      message: 'Missing MCP server URL',
      diagnostics: makeHttpDiagnostics('invalid_url', null, null, secrets),
    };
  }
  const { result, httpStatus, message } = await probeHttpMcp(
    opts.fetchImpl ?? globalThis.fetch,
    target.url,
    target.headers ?? {},
    timeoutMs,
  );
  if (result.status === 'connected') {
    const tools = result.tools ?? [];
    return {
      status: 'connected',
      toolCount: tools.length,
      tools,
      message: `Connected (${tools.length} tools)`,
      ...(result.detectedTransport !== undefined
        ? { detectedTransport: result.detectedTransport }
        : {}),
    };
  }
  if (result.statusReason === 'timeout') {
    return {
      status: 'error',
      statusReason: 'timeout',
      message: `MCP handshake timed out after ${timeoutMs}ms`,
      diagnostics: makeHttpDiagnostics('timeout', null, target.url, secrets),
    };
  }
  if (result.status === 'needs_auth') {
    const code: 401 | 403 = httpStatus === 403 ? 403 : 401;
    const reason = code === 403 ? 'forbidden' : 'unauthorized';
    return {
      status: 'needs_reauth',
      httpStatus: code,
      message:
        code === 403
          ? 'Access forbidden — check API key or permissions (HTTP 403)'
          : 'Authentication required (HTTP 401)',
      diagnostics: makeHttpDiagnostics(reason, code, target.url, secrets),
    };
  }
  if (httpStatus !== undefined) {
    const reason = `http_${httpStatus}`;
    return {
      status: 'error',
      statusReason: reason,
      message: `Upstream MCP server returned HTTP ${httpStatus}`,
      diagnostics: makeHttpDiagnostics(reason, httpStatus, target.url, secrets),
    };
  }
  return {
    status: 'error',
    statusReason: 'unreachable',
    message: redactText(message ?? 'Unable to reach MCP server', secrets),
    diagnostics: makeHttpDiagnostics('unreachable', null, target.url, secrets),
  };
}

export async function probeStdioTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const safe = assertSafeStdioCommand(target.command ?? '', target.args ?? []);
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  const killTree = opts.killProcessTreeFn ?? defaultKillProcessTree;
  const secrets = redactList(target.env);
  const endpointLabel = redactText([safe.command, ...safe.args].join(' ').trim(), secrets);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const transport = new DetachedStdioTransport({
    command: safe.command,
    args: safe.args,
    ...(target.env ? { env: target.env } : {}),
  });
  let spawnedPid: number | null = null;
  let killed = false;
  const killSpawned = () => {
    const pid = spawnedPid ?? transport.pid;
    if (!killed && pid !== null) {
      killed = true;
      killTree(pid);
    }
  };
  const origStart = transport.start.bind(transport);
  transport.start = async () => {
    await origStart();
    spawnedPid = transport.pid;
    if (controller.signal.aborted) {
      killSpawned();
    }
  };
  controller.signal.addEventListener('abort', killSpawned, { once: true });
  const client = new Client({ name: 'cairn-paste-probe', version: '0.1.0' });

  try {
    await client.connect(transport, { signal: controller.signal });
    const tools = await listAllTools(client, { signal: controller.signal });
    return {
      status: 'connected',
      toolCount: tools.length,
      tools,
      message: `Connected (${tools.length} tools)`,
      detectedTransport: 'stdio',
    };
  } catch (err) {
    const rawTail = transport.stderrTail(STDERR_TAIL_MAX_LINES);
    const stderrTail = rawTail === null ? null : redactText(rawTail, secrets);
    if (controller.signal.aborted) {
      return {
        status: 'error',
        statusReason: 'timeout',
        message: `MCP stdio handshake timed out after ${timeoutMs}ms`,
        diagnostics: {
          statusReason: 'timeout',
          httpStatus: null,
          endpoint: endpointLabel,
          stderrTail,
          hint: 'Process did not complete MCP initialization before timeout; inspect stderr output for missing dependencies or prompts.',
        },
      };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = redactText(rawMsg, secrets);
    if (transport.spawnErrorCode() === 'ENOENT' || rawMsg.includes('ENOENT')) {
      return {
        status: 'error',
        statusReason: 'command_not_found',
        message: `Command not found: "${safe.command}"`,
        diagnostics: {
          statusReason: 'command_not_found',
          httpStatus: null,
          endpoint: endpointLabel,
          stderrTail,
          hint: stdioMissingCommandHint(safe.command),
        },
      };
    }
    if (err instanceof ProtocolError) {
      return {
        status: 'error',
        statusReason: 'rpc_error',
        message: msg,
        diagnostics: {
          statusReason: 'rpc_error',
          httpStatus: null,
          endpoint: endpointLabel,
          stderrTail,
          hint: 'MCP server returned a JSON-RPC protocol error; check arguments and required environment variables.',
        },
      };
    }
    if (rawMsg.includes('Connection closed')) {
      return {
        status: 'error',
        statusReason: 'exited',
        message: `MCP stdio process exited before handshake completed: ${msg}`,
        diagnostics: {
          statusReason: 'exited',
          httpStatus: null,
          endpoint: endpointLabel,
          stderrTail,
          hint: 'Process exited during startup; inspect stderr output for missing environment variables or runtime errors.',
        },
      };
    }
    return {
      status: 'error',
      statusReason: 'spawn_error',
      message: `Failed to start "${safe.command}": ${msg}`,
      diagnostics: {
        statusReason: 'spawn_error',
        httpStatus: null,
        endpoint: endpointLabel,
        stderrTail,
        hint: `Check executable permissions and arguments for "${safe.command}".`,
      },
    };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', killSpawned);
    killSpawned();
    await client.close().catch(() => {});
  }
}

export async function probeMcpPasteTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions = {},
): Promise<PasteProbeResult> {
  if (target.kind === 'http') {
    return probePasteHttpTarget(target, opts);
  }
  return probeStdioTarget(target, opts);
}

export interface ParseAndProbeMcpPasteResult {
  parsed: ParsedMcpPasteResult;
  probe: PasteProbeResult | null;
  secretValues: Record<string, string>;
}

function substituteSecretPlaceholders(
  raw: string,
  secrets: Readonly<Record<string, string>>,
): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const key = (a ?? b) as string;
    const val = secrets[key];
    return typeof val === 'string' && val !== '' ? val : m;
  });
}

function hydrateTargetForProbe(
  target: ParsedMcpServer,
  secrets?: Readonly<Record<string, string>>,
): ParsedMcpServer {
  if (!secrets || Object.keys(secrets).length === 0) return target;
  const nextHeaders = target.headers
    ? Object.fromEntries(
        Object.entries(target.headers).map(([k, v]) => [
          k,
          substituteSecretPlaceholders(v, secrets),
        ]),
      )
    : undefined;
  const nextEnv = target.env
    ? Object.fromEntries(
        Object.entries(target.env).map(([k, v]) => [k, substituteSecretPlaceholders(v, secrets)]),
      )
    : undefined;
  return {
    ...target,
    ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
    ...(nextEnv !== undefined ? { env: nextEnv } : {}),
  };
}

export async function parseAndProbeMcpPaste(
  rawInput: string,
  opts: {
    probe?: boolean;
    secrets?: Readonly<Record<string, string>>;
    probeOptions?: PasteProbeOptions;
  } = {},
): Promise<ParseAndProbeMcpPasteResult> {
  const { parsed, secretValues } = parseMcpPasteWithSecretValues(rawInput);
  registerSecretValues([...Object.values(secretValues), ...Object.values(opts.secrets ?? {})]);
  const secrets = { ...secretValues, ...(opts.secrets ?? {}) };
  if (opts.probe !== true) {
    return { parsed, probe: null, secretValues };
  }
  const hydrated = hydrateTargetForProbe(parsed.primary, secrets);
  const probe = await probeMcpPasteTarget(hydrated, opts.probeOptions);
  return { parsed, probe, secretValues };
}
