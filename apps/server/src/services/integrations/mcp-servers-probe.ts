import { DetachedStdioTransport } from '@cairn/oar-runtime/stdio-mcp-proxy';
import {
  BRAND,
  type McpConnectorStatus,
  type McpConnectorTool,
  registerSecretValues,
} from '@cairn/shared';
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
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
import { brokerConnectorFetch, type McpConnectorDeps } from './mcp-servers-store.js';

const MAX_TOOL_PAGES = 10;

export interface ProbeResult {
  status: Exclude<McpConnectorStatus, 'unchecked'>;
  statusReason: string | null;
  toolCount: number | null;
  tools: McpConnectorTool[] | null;
}

export function probeFailure(err: unknown): ProbeResult {
  const status = err instanceof SdkHttpError ? err.status : undefined;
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
  // Set when the failure is an HTTP status (401/403/other), for the paste route's wording.
  httpStatus?: number;
  message?: string;
}

// The one HTTP probe: initialize, then every tools/list page, one deadline, one error
// classification. The add-path check and the paste probe both map its outcome.
async function probeHttpMcp(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeout: number,
): Promise<HttpProbeOutcome> {
  const deadline = AbortSignal.timeout(timeout);
  const client = new Client({ name: BRAND.cliCommandName, version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
    fetch: (input, init) =>
      fetchFn(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }),
  });
  try {
    await client.connect(transport, { timeout });
    const tools = await listAllTools(client, { timeout });
    return {
      result: { status: 'connected', statusReason: null, toolCount: tools.length, tools },
    };
  } catch (err) {
    const result: ProbeResult = deadline.aborted
      ? { status: 'error', statusReason: 'timeout', toolCount: null, tools: null }
      : probeFailure(err);
    const status = err instanceof SdkHttpError ? err.status : undefined;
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
    await client.close().catch(() => {});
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

async function probePasteHttpTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  if (target.url === undefined) {
    return { status: 'error', statusReason: 'invalid_url', message: 'Missing MCP server URL' };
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
    };
  }
  if (result.statusReason === 'timeout') {
    return {
      status: 'error',
      statusReason: 'timeout',
      message: `MCP handshake timed out after ${timeoutMs}ms`,
    };
  }
  if (result.status === 'needs_auth') {
    return {
      status: 'needs_reauth',
      httpStatus: httpStatus === 403 ? 403 : 401,
      message:
        httpStatus === 403
          ? 'Access forbidden — check API key or permissions (HTTP 403)'
          : 'Authentication required (HTTP 401)',
    };
  }
  if (httpStatus !== undefined) {
    return {
      status: 'error',
      statusReason: `http_${httpStatus}`,
      message: `Upstream MCP server returned HTTP ${httpStatus}`,
    };
  }
  return {
    status: 'error',
    statusReason: 'unreachable',
    message: message ?? 'Unable to reach MCP server',
  };
}

export async function probeStdioTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const safe = assertSafeStdioCommand(target.command ?? '', target.args ?? []);
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  const killTree = opts.killProcessTreeFn ?? defaultKillProcessTree;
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
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        status: 'error',
        statusReason: 'timeout',
        message: `MCP stdio handshake timed out after ${timeoutMs}ms`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof ProtocolError) {
      return {
        status: 'error',
        statusReason: 'rpc_error',
        message: msg,
      };
    }
    if (msg.includes('Connection closed')) {
      return {
        status: 'error',
        statusReason: 'exited',
        message: `MCP stdio process exited before handshake completed: ${msg}`,
      };
    }
    return {
      status: 'error',
      statusReason: 'spawn_error',
      message: `Failed to start "${safe.command}": ${msg}`,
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
