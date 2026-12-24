import type { McpConnectorTool } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';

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

export type KillProcessTreeFn = (pid: number) => void;

export interface PasteProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  killProcessTreeFn?: KillProcessTreeFn;
}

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
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (code !== 'ESRCH') {
        console.warn('[mcp-paste] failed to SIGKILL child process', {
          pid,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
