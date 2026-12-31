import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { DOUBAO_ACP_AGENT_ID } from '@cairn/shared';
import {
  formatDoubaoStorageOverflowHint,
  isDoubaoAcpAgent,
  isDoubaoStorageOverflowError,
} from './doubao-storage-hygiene.js';
import { resolveAcpSpawnCommand } from './platform.js';
import { type AcpProcess, AcpRequestRejectError, acpChildEnv } from './process.js';
import { AcpOpenError, mergeAgentEnv } from './wire-helpers.js';

const HELPER_ERROR_RE = /HELPER_UNAVAILABLE|MCP_HELPER|doubao_mcp_helper/i;
const NATIVE_LOG_FILE_RE = /^doubao-.*\.log$/i;
const WIN_EXECUTABLE_RE = /\.(?:exe|cmd|bat)$/i;
const WIN_SHIM_RE = /\.(?:cmd|bat)$/i;
const NODE_BIN_RE = /(?:^|[\\/])node(?:\.exe)?$/i;
const DEFAULT_MAX_LOG_LINES = 8;
const MAX_SCANNED_LOG_FILES = 5;
const MAX_SUMMARY_EXCERPT_CHARS = 400;
const DEFAULT_HELPER_RETRY_DELAY_MS = 250;

export interface DoubaoMcpHelperDiagnostics {
  readonly helperPath: string;
  readonly helperExists: boolean;
  readonly helperDllPath?: string;
  readonly helperDllExists?: boolean;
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
  readonly exists?: (path: string) => boolean;
  readonly readShim?: (path: string) => string | null;
}

export interface DoubaoMcpFallbackInfo {
  readonly reason: 'HELPER_UNAVAILABLE';
  readonly diagnostics: string;
}

function isWindowsStylePath(filePath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(filePath) || filePath.includes('\\');
}

function pathApiFor(targetPath: string): typeof win32 | typeof posix {
  return process.platform === 'win32' || isWindowsStylePath(targetPath) ? win32 : posix;
}

function readEnvEntry(
  env: Readonly<Record<string, string | null | undefined>>,
  key: string,
  caseInsensitive: boolean,
): { readonly found: boolean; readonly value: string | undefined } {
  if (key in env) {
    const val = env[key];
    return {
      found: true,
      value: typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined,
    };
  }
  if (!caseInsensitive) return { found: false, value: undefined };
  const upper = key.toUpperCase();
  for (const [k, val] of Object.entries(env)) {
    if (k.toUpperCase() === upper) {
      return {
        found: true,
        value: typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined,
      };
    }
  }
  return { found: false, value: undefined };
}

function readEnvValue(
  env: Readonly<Record<string, string | null | undefined>> | undefined,
  key: string,
  fallbackToProcessEnv: boolean,
  caseInsensitive: boolean,
): string | undefined {
  if (env !== undefined) {
    const match = readEnvEntry(env, key, caseInsensitive);
    if (match.found) return match.value;
  }
  if (!fallbackToProcessEnv) return undefined;
  return readEnvEntry(process.env, key, caseInsensitive).value;
}

function toProcessEnv(
  env: Readonly<Record<string, string | null | undefined>> | undefined,
): NodeJS.ProcessEnv | undefined {
  if (env === undefined) return undefined;
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function resolveLocalAppDataDir(
  opts: CollectDoubaoMcpHelperDiagnosticsOptions,
  isWindows: boolean,
): string | undefined {
  const localAppData = readEnvValue(opts.env, 'LOCALAPPDATA', isWindows, isWindows);
  if (localAppData !== undefined) return localAppData;
  if (!isWindows) return undefined;
  const userProfile = readEnvValue(opts.env, 'USERPROFILE', true, true);
  if (userProfile === undefined) return undefined;
  return pathApiFor(userProfile).join(userProfile, 'AppData', 'Local');
}

function resolveCandidateHelperDirs(
  opts: CollectDoubaoMcpHelperDiagnosticsOptions,
  platform: NodeJS.Platform,
  isWindows: boolean,
): readonly string[] {
  const command = opts.command.trim();
  const hasSep = command.includes('/') || (isWindows && command.includes('\\'));
  const dirs: string[] = [];
  const seen = new Set<string>();
  const pushDir = (dir: string | undefined) => {
    if (dir === undefined || dir.trim() === '') return;
    const key = isWindows ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };

  if (hasSep && !(isWindows && WIN_SHIM_RE.test(command))) {
    pushDir(pathApiFor(command).dirname(command));
  } else {
    const exists = opts.exists ?? existsSync;
    const resolved = resolveAcpSpawnCommand(command, [], {
      platform,
      ...(opts.env !== undefined ? { env: toProcessEnv(opts.env) } : {}),
      ...(opts.exists !== undefined ? { isExecutableFile: exists, fileExists: exists } : {}),
      ...(opts.readShim !== undefined ? { readShim: opts.readShim } : {}),
    });
    if (resolved === null) {
      pushDir(pathApiFor(command).dirname(command));
    } else if (NODE_BIN_RE.test(resolved.command)) {
      const scriptArg = resolved.args[0];
      if (typeof scriptArg === 'string' && scriptArg.trim() !== '') {
        const scriptApi = pathApiFor(scriptArg);
        const scriptDir = scriptApi.dirname(scriptArg);
        pushDir(scriptDir);
        const parentDir = scriptApi.dirname(scriptDir);
        if (parentDir !== scriptDir) {
          pushDir(parentDir);
          pushDir(scriptApi.join(parentDir, 'bin'));
          pushDir(scriptApi.join(parentDir, 'native'));
          if (isWindows) {
            for (const archPkg of ['doubao-cli-win32-x64', 'doubao-cli-win32-arm64']) {
              pushDir(scriptApi.join(parentDir, 'node_modules', '@bytedance', archPkg, 'bin'));
              pushDir(scriptApi.join(parentDir, 'node_modules', '@bytedance', archPkg));
            }
            const scopeDir = scriptApi.dirname(parentDir);
            if (scopeDir !== parentDir) {
              for (const archPkg of ['doubao-cli-win32-x64', 'doubao-cli-win32-arm64']) {
                pushDir(scriptApi.join(scopeDir, archPkg, 'bin'));
                pushDir(scriptApi.join(scopeDir, archPkg));
              }
            }
          }
        }
      }
      pushDir(pathApiFor(resolved.resolvedPath).dirname(resolved.resolvedPath));
    } else {
      pushDir(pathApiFor(resolved.command).dirname(resolved.command));
    }
  }

  if (isWindows) {
    const localAppData = resolveLocalAppDataDir(opts, true);
    if (localAppData !== undefined) {
      const localApi = pathApiFor(localAppData);
      pushDir(localApi.join(localAppData, 'Programs', 'doubao'));
      pushDir(localApi.join(localAppData, 'doubao_cli', 'bin'));
      pushDir(localApi.join(localAppData, 'doubao_cli'));
    }
  }
  return dirs;
}

function resolveNativeLogDir(
  opts: CollectDoubaoMcpHelperDiagnosticsOptions,
  isWindows: boolean,
): string | undefined {
  if (opts.logDir !== undefined && opts.logDir.trim() !== '') return opts.logDir;
  const localAppData = resolveLocalAppDataDir(opts, isWindows);
  if (localAppData === undefined) return undefined;
  return pathApiFor(localAppData).join(localAppData, 'doubao_cli', 'logs', 'native');
}

function listRecentNativeLogs(logDir: string): readonly string[] {
  try {
    return readdirSync(logDir)
      .filter((name) => NATIVE_LOG_FILE_RE.test(name))
      .map((name) => {
        const fullPath = pathApiFor(logDir).join(logDir, name);
        try {
          return { fullPath, mtimeMs: statSync(fullPath).mtimeMs };
        } catch {
          return { fullPath, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fullPath.localeCompare(a.fullPath))
      .slice(0, MAX_SCANNED_LOG_FILES)
      .map((entry) => entry.fullPath);
  } catch {
    return [];
  }
}

function selectNativeLogAndLines(
  logDir: string,
  maxLines: number,
): { readonly logFile?: string; readonly logLines: readonly string[] } {
  const candidates = listRecentNativeLogs(logDir);
  for (const candidate of candidates) {
    const lines = extractHelperLogLines(candidate, maxLines);
    if (lines.length > 0) return { logFile: candidate, logLines: lines };
  }
  return candidates[0] !== undefined ? { logFile: candidates[0], logLines: [] } : { logLines: [] };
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
  const isWindows =
    platform === 'win32' ||
    WIN_EXECUTABLE_RE.test(opts.command) ||
    isWindowsStylePath(opts.command);
  const helperName = isWindows ? 'doubao_mcp_helper.exe' : 'doubao_mcp_helper';
  const exists = opts.exists ?? existsSync;
  const candidateDirs = resolveCandidateHelperDirs(opts, platform, isWindows);
  const selectedDir =
    candidateDirs.find((dir) => {
      const dirApi = pathApiFor(dir);
      return (
        exists(dirApi.join(dir, helperName)) ||
        (isWindows && exists(dirApi.join(dir, 'mcp_helper.dll')))
      );
    }) ??
    candidateDirs[0] ??
    pathApiFor(opts.command).dirname(opts.command);
  const api = pathApiFor(selectedDir);
  const helperPath = api.join(selectedDir, helperName);
  const helperExists = exists(helperPath);
  const helperDllPath = isWindows ? api.join(selectedDir, 'mcp_helper.dll') : undefined;
  const helperDllExists = helperDllPath !== undefined ? exists(helperDllPath) : undefined;
  const logDir = resolveNativeLogDir(opts, isWindows);
  const maxLines = opts.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const { logFile, logLines } =
    logDir !== undefined ? selectNativeLogAndLines(logDir, maxLines) : { logLines: [] };
  const parts = [`helper=${helperPath} (${helperExists ? 'present' : 'missing'})`];
  if (helperDllPath !== undefined && helperDllExists !== undefined) {
    parts.push(`dll=${helperDllPath} (${helperDllExists ? 'present' : 'missing'})`);
  }
  if (logFile !== undefined) parts.push(`log=${logFile}`);
  if (logLines.length > 0) {
    parts.push(`excerpt=${logLines.join(' | ').slice(0, MAX_SUMMARY_EXCERPT_CHARS)}`);
  }
  if (!helperExists || helperDllExists === false) {
    parts.push(
      isWindows
        ? 'remediation=reinstall @bytedance/doubao-cli or restore quarantined doubao_mcp_helper.exe/mcp_helper.dll'
        : 'remediation=reinstall @bytedance/doubao-cli',
    );
  }
  return {
    helperPath,
    helperExists,
    ...(helperDllPath !== undefined ? { helperDllPath } : {}),
    ...(helperDllExists !== undefined ? { helperDllExists } : {}),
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
  readonly forbidMcpFallback?: boolean;
  readonly retryDelayMs?: number;
}): Promise<{ readonly response: unknown; readonly mcpFallback?: DoubaoMcpFallbackInfo }> {
  try {
    const response = await args.proc.sendRequest(args.method, {
      ...args.params,
      mcpServers: args.acpMcpServers,
    });
    return { response };
  } catch (error) {
    if (isDoubaoAcpAgent(args.agentId, args.command) && isDoubaoStorageOverflowError(error)) {
      const hint = formatDoubaoStorageOverflowHint({
        env: acpChildEnv(mergeAgentEnv(args.agentEnv, args.sessionEnv)),
      });
      throw new AcpOpenError(
        `${args.formatFailure(error)} [${hint}]`,
        args.proc.stderrTailForDiagnostics(),
      );
    }
    if (
      args.agentId !== DOUBAO_ACP_AGENT_ID ||
      !isDoubaoMcpHelperUnavailableError(error, args.proc.stderrTailForDiagnostics())
    ) {
      throw error;
    }
    const diag = collectDoubaoMcpHelperDiagnostics({
      command: args.command,
      env: acpChildEnv(mergeAgentEnv(args.agentEnv, args.sessionEnv)),
    });
    let finalError: unknown = error;
    if (args.acpMcpServers.length > 0 && diag.helperExists && diag.helperDllExists !== false) {
      const delayMs = args.retryDelayMs ?? DEFAULT_HELPER_RETRY_DELAY_MS;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        const response = await args.proc.sendRequest(args.method, {
          ...args.params,
          mcpServers: args.acpMcpServers,
        });
        return { response };
      } catch (retryWithMcpError) {
        finalError = retryWithMcpError;
      }
    }
    if (args.forbidMcpFallback === true) {
      throw new AcpOpenError(
        `${args.formatFailure(finalError)} [Coordinator MCP policy forbids opening a session without mounted MCP servers; ${diag.summary}]`,
        args.proc.stderrTailForDiagnostics(),
      );
    }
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
