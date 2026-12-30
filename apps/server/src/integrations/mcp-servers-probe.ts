import { BRAND, type McpConnectorStatus, type McpConnectorTool } from '@cairn/shared';
import {
  type Client,
  SdkError,
  SdkErrorCode,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { connectMcpHttpClient, extractMcpHttpStatus } from './mcp-http-transport.js';
import { MCP_PASTE_PROBE_TIMEOUT_MS, type McpHttpProtocol } from './mcp-paste-types.js';
import { brokerConnectorFetch, type McpConnectorDeps } from './mcp-servers-store.js';

const MAX_TOOL_PAGES = 10;

export interface ProbeResult {
  status: Exclude<McpConnectorStatus, 'unchecked'>;
  statusReason: string | null;
  toolCount: number | null;
  tools: McpConnectorTool[] | null;
  detectedTransport?: McpHttpProtocol;
}

function probeFailure(err: unknown): ProbeResult {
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

async function probeHttpMcp(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeout: number,
): Promise<ProbeResult> {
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
      status: 'connected',
      statusReason: null,
      toolCount: tools.length,
      tools,
      detectedTransport: connected.protocol,
    };
  } catch (err) {
    return deadline.aborted
      ? { status: 'error', statusReason: 'timeout', toolCount: null, tools: null }
      : probeFailure(err);
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function probeMcpServer(
  deps: McpConnectorDeps,
  url: string,
  headers: Record<string, string>,
): Promise<ProbeResult> {
  return probeHttpMcp(
    brokerConnectorFetch(deps),
    url,
    headers,
    deps.checkTimeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS,
  );
}
