import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DOUBAO_ACP_AGENT_ID } from '@cairn/shared';
import { type AcpProcess, AcpRequestRejectError } from './process.js';
import { AcpOpenError, mergeAgentEnv } from './wire-helpers.js';

const HELPER_ERROR_RE = /HELPER_UNAVAILABLE|MCP_HELPER|doubao_mcp_helper/i;
const NATIVE_LOG_FILE_RE = /^doubao-.*\.log$/i;
const DEFAULT_MAX_LOG_LINES = 8;
const MAX_SUMMARY_EXCERPT_CHARS = 400;

export interface DoubaoMcpHelperDiagnostics {
  readonly helperPath: string;
  readonly helperExists: boolean;
  readonly logDir?: string;
  readonly logFile?: string;
  readonly logLines: readonly string[];
  readonly summary: string;
}

export interface CollectDoubaoMcpHelperDiagnosticsOptions {
  readonly command: string;
  readonly env?: Readonly<Record<string, string | null | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly logDir?: string;
  readonly maxLogLines?: number;
}

export interface DoubaoMcpFallbackInfo {
  readonly reason: 'HELPER_UNAVAILABLE';
  readonly diagnostics: string;
}

function readEnvValue(
  env: Readonly<Record<string, string | null | undefined>> | undefined,
  key: string,
  fallbackToProcessEnv: boolean,
): string | undefined {
  if (env !== undefined && key in env) {
    const val = env[key];
    return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined;
  }
  if (!fallbackToProcessEnv) return undefined;
  const val = process.env[key];
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined;
}

function resolveNativeLogDir(
  opts: CollectDoubaoMcpHelperDiagnosticsOptions,
  isWindows: boolean,
): string | undefined {
  if (opts.logDir !== undefined && opts.logDir.trim() !== '') return opts.logDir;
  const localAppData = readEnvValue(opts.env, 'LOCALAPPDATA', isWindows);
  if (localAppData !== undefined) return join(localAppData, 'doubao_cli', 'logs', 'native');
  if (!isWindows) return undefined;
  const userProfile = readEnvValue(opts.env, 'USERPROFILE', true);
  if (userProfile !== undefined) {
    return join(userProfile, 'AppData', 'Local', 'doubao_cli', 'logs', 'native');
  }
  return undefined;
}

function findLatestNativeLog(logDir: string): string | undefined {
  try {
    const candidates = readdirSync(logDir)
      .filter((name) => NATIVE_LOG_FILE_RE.test(name))
      .map((name) => {
        const fullPath = join(logDir, name);
        try {
          return { fullPath, mtimeMs: statSync(fullPath).mtimeMs };
        } catch {
          return { fullPath, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fullPath.localeCompare(a.fullPath));
    return candidates[0]?.fullPath;
  } catch {
    return undefined;
  }
}

function extractHelperLogLines(logFile: string, maxLines: number): readonly string[] {
  try {
    const content = readFileSync(logFile, 'utf8');
    const matched = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && HELPER_ERROR_RE.test(line));
    return matched.slice(-maxLines);
  } catch {
    return [];
  }
}

export function isDoubaoMcpHelperUnavailableError(error: unknown, stderrTail = ''): boolean {
  if (stderrTail.length > 0 && HELPER_ERROR_RE.test(stderrTail)) return true;
  if (error instanceof Error && HELPER_ERROR_RE.test(error.message)) return true;
  if (error instanceof AcpRequestRejectError && error.rpc.data !== undefined) {
    try {
      if (HELPER_ERROR_RE.test(JSON.stringify(error.rpc.data))) return true;
    } catch {
      return false;
    }
  }
  return typeof error === 'string' && HELPER_ERROR_RE.test(error);
}

export function collectDoubaoMcpHelperDiagnostics(
  opts: CollectDoubaoMcpHelperDiagnosticsOptions,
): DoubaoMcpHelperDiagnostics {
  const platform = opts.platform ?? process.platform;
  const isWindows = platform === 'win32' || /\.exe$/i.test(opts.command);
  const helperName = isWindows ? 'doubao_mcp_helper.exe' : 'doubao_mcp_helper';
  const helperPath = join(dirname(opts.command), helperName);
  const helperExists = existsSync(helperPath);
  const logDir = resolveNativeLogDir(opts, isWindows);
  const logFile = logDir !== undefined ? findLatestNativeLog(logDir) : undefined;
  const maxLines = opts.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const logLines = logFile !== undefined ? extractHelperLogLines(logFile, maxLines) : [];
  const parts = [`helper=${helperPath} (${helperExists ? 'present' : 'missing'})`];
  if (logFile !== undefined) parts.push(`log=${logFile}`);
  if (logLines.length > 0) {
    parts.push(`excerpt=${logLines.join(' | ').slice(0, MAX_SUMMARY_EXCERPT_CHARS)}`);
  }
  return {
    helperPath,
    helperExists,
    ...(logDir !== undefined ? { logDir } : {}),
    ...(logFile !== undefined ? { logFile } : {}),
    logLines,
    summary: parts.join('; '),
  };
}

export async function sendAcpSessionOpenWithDoubaoFallback(args: {
  readonly proc: AcpProcess;
  readonly agentId: string;
  readonly command: string;
  readonly agentEnv?: Readonly<Record<string, string>>;
  readonly sessionEnv?: Readonly<Record<string, string | null>>;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly acpMcpServers: readonly unknown[];
  readonly formatFailure: (error: unknown) => string;
}): Promise<{ readonly response: unknown; readonly mcpFallback?: DoubaoMcpFallbackInfo }> {
  try {
    const response = await args.proc.sendRequest(args.method, {
      ...args.params,
      mcpServers: args.acpMcpServers,
    });
    return { response };
  } catch (error) {
    if (
      args.agentId !== DOUBAO_ACP_AGENT_ID ||
      !isDoubaoMcpHelperUnavailableError(error, args.proc.stderrTailForDiagnostics())
    ) {
      throw error;
    }
    const diag = collectDoubaoMcpHelperDiagnostics({
      command: args.command,
      env: mergeAgentEnv(args.agentEnv, args.sessionEnv),
    });
    if (args.acpMcpServers.length === 0) {
      throw new AcpOpenError(
        `${args.formatFailure(error)} [${diag.summary}]`,
        args.proc.stderrTailForDiagnostics(),
      );
    }
    try {
      const response = await args.proc.sendRequest(args.method, {
        ...args.params,
        mcpServers: [],
      });
      return {
        response,
        mcpFallback: { reason: 'HELPER_UNAVAILABLE', diagnostics: diag.summary },
      };
    } catch (retryError) {
      throw new AcpOpenError(
        `${args.formatFailure(retryError)} [${diag.summary}]`,
        args.proc.stderrTailForDiagnostics(),
      );
    }
  }
}
