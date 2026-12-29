import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { McpServer } from '@botiverse/oar';
import {
  type AcpAgentSource,
  INLINE_IMAGE_MIME_BY_EXT,
  isAcpHistoryOnlySessionError,
} from '@cairn/shared';
import { evaluateWorkerActionSafety } from '../engine/worker-safety.js';
import { UnsupportedOptionError } from '../harnesses/runtimes.js';
import type { AcpAgentConfig, ResolvedAcpAgentConfig } from './config.js';
import { ACP_RPC_ERROR_CODE, type AcpIncomingRequest, AcpRequestRejectError } from './process.js';
import {
  type AcpPermissionPolicy,
  type AcpStreamRecordPart,
  acpPermissionRequestView,
  isLooseRecord,
  mapAcpPermissionAnswer,
  mapAcpQuestion,
  mapAcpUnsupportedClientMethod,
  selectAcpPermissionOption,
  selectAcpRejectOption,
} from './translate.js';

export class AcpOpenError extends Error {
  readonly stderrTail: string;

  constructor(message: string, stderrTail: string) {
    super(message);
    this.name = 'AcpOpenError';
    this.stderrTail = stderrTail;
  }
}

export const ACP_METHOD = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionClose: 'session/close',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionSetModel: 'session/set_model',
  sessionSetConfigOption: 'session/set_config_option',
  sessionSetMode: 'session/set_mode',
  requestPermission: 'session/request_permission',
} as const;

export const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

export const ACP_CLIENT_INFO = {
  name: 'cairn',
  version: '0.1.0',
} as const;

const ACP_UNSUPPORTED_CLIENT_METHODS = new Set<string>([
  'fs/read_text_file',
  'fs/write_text_file',
  'terminal/create',
  'terminal/output',
  'terminal/release',
  'terminal/wait_for_exit',
  'terminal/kill',
  'elicitation/create',
  'elicitation/complete',
]);

const ACP_ASK_USER_METHODS = new Set<string>(['ask_user']);
const RESERVED_MCP_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);
export interface AcpToolPermissionPolicy {
  readonly kind: 'mcp-server-allowlist';
  readonly allowedServerNames: readonly string[];
  readonly protectedWritePaths?: readonly string[];
}

const ACP_TOOL_PERMISSION_POLICY_KEY = '__cairnAcpToolPermissionPolicy';

export function withAcpToolPermissionPolicy<T extends object>(
  options: T,
  policy: AcpToolPermissionPolicy,
): T {
  return { ...options, [ACP_TOOL_PERMISSION_POLICY_KEY]: policy };
}

export function readAcpToolPermissionPolicy(value: unknown): AcpToolPermissionPolicy | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const raw = (value as Record<string, unknown>)[ACP_TOOL_PERMISSION_POLICY_KEY];
  if (raw === null || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== 'mcp-server-allowlist' || !Array.isArray(rec.allowedServerNames)) {
    return undefined;
  }
  const names = rec.allowedServerNames
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    .map((name) => name.trim());
  const rawProtected = Array.isArray(rec.protectedWritePaths) ? rec.protectedWritePaths : [];
  const protectedWritePaths = rawProtected
    .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    .map((p) => p.trim());
  return {
    kind: 'mcp-server-allowlist',
    allowedServerNames: names,
    ...(protectedWritePaths.length > 0 ? { protectedWritePaths } : {}),
  };
}

/**
 * Builds a macOS Seatbelt profile that denies file writes to the session cwd and
 * any configured protectedWritePaths while leaving Doubao's own state dirs,
 * network, keychain and Unix-socket MCP traffic untouched. Seatbelt `deny` rules
 * override any inner sandbox rules and inherit across fork/exec so Bash or python
 * subprocesses spawned by an auto-approved shell tool also get EPERM.
 */
export function buildAcpWriteDenySandboxProfile(
  cwd: string,
  policy: AcpToolPermissionPolicy,
  opts: {
    readonly platform?: string;
    readonly sandboxExecPath?: string;
    readonly exists?: (path: string) => boolean;
    readonly realpath?: (path: string) => string;
  } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const sandboxExecPath = opts.sandboxExecPath ?? '/usr/bin/sandbox-exec';
  const exists = opts.exists ?? existsSync;
  if (platform !== 'darwin' || !exists(sandboxExecPath)) return null;
  const real = opts.realpath ?? realpathSync;
  const safeRealpath = (target: string): string => {
    try {
      return real(target);
    } catch {
      try {
        return join(real(dirname(target)), basename(target));
      } catch {
        return resolve(target);
      }
    }
  };
  const escapeSeatbelt = (value: string): string =>
    value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const targets = [
    ...new Set([cwd, ...(policy.protectedWritePaths ?? [])].map(safeRealpath)),
  ].filter((p) => p.length > 1);
  if (targets.length === 0) return null;
  return [
    '(version 1)',
    '(allow default)',
    ...targets.map((p) => `(deny file-write* (subpath "${escapeSeatbelt(p)}"))`),
  ].join('\n');
}

/**
 * ACP agents (verified on Doubao ACP) label MCP tool permission requests as
 * `"<serverName> / <toolName>"`. Match the exact server prefix with a single-segment
 * tool token so lookalike prefixes or trailing natural language never pass.
 */
export function isAllowedAcpMcpToolTitle(
  title: string | null,
  allowedServerNames: readonly string[],
): boolean {
  if (title === null || allowedServerNames.length === 0) return false;
  for (const serverName of allowedServerNames) {
    const prefix = `${serverName} / `;
    if (!title.startsWith(prefix)) continue;
    const toolPart = title.slice(prefix.length);
    if (toolPart.length > 0 && !/\s/.test(toolPart) && !toolPart.includes('/')) {
      return true;
    }
  }
  return false;
}

export interface AcpPromptImageInput {
  readonly path: string;
  readonly mediaType?: string;
  readonly data?: string;
}

export function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

export function sourceOf(
  agent: AcpAgentConfig | ResolvedAcpAgentConfig,
): AcpAgentSource | undefined {
  return 'source' in agent ? agent.source : undefined;
}

export function mergeAgentEnv(
  agentEnv: Readonly<Record<string, string>> | undefined,
  sessionEnv: Readonly<Record<string, string | null>> | undefined,
): Readonly<Record<string, string | null>> | undefined {
  if (agentEnv === undefined && sessionEnv === undefined) return undefined;
  return { ...(agentEnv ?? {}), ...(sessionEnv ?? {}) };
}

function isHttpServer(server: McpServer): server is Extract<McpServer, { readonly type: 'http' }> {
  return 'type' in server && server.type === 'http';
}

function envPairs(values: Readonly<Record<string, string>> | undefined) {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }));
}

export function serializeAcpMcpServers(
  servers: readonly McpServer[] | undefined,
  httpSupported: boolean,
): Record<string, unknown>[] {
  if (servers === undefined || servers.length === 0) return [];
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const server of servers) {
    const name = server.name.trim();
    if (name === '' || RESERVED_MCP_NAMES.has(name)) {
      throw new UnsupportedOptionError(
        'mcpServers',
        `invalid MCP server name ${JSON.stringify(server.name)}`,
      );
    }
    if (seen.has(name)) {
      throw new UnsupportedOptionError(
        'mcpServers',
        `duplicate MCP server name ${JSON.stringify(name)}`,
      );
    }
    seen.add(name);
    if (isHttpServer(server)) {
      if (!httpSupported) {
        throw new UnsupportedOptionError(
          'mcpServers',
          `the ACP agent initialize declares no mcpCapabilities.http (${JSON.stringify(name)})`,
        );
      }
      out.push({
        type: 'http',
        name,
        url: server.url,
        headers: envPairs(server.headers),
      });
    } else {
      out.push({
        name,
        command: server.command,
        args: [...(server.args ?? [])],
        env: envPairs(server.env),
      });
    }
  }
  return out;
}

export function acpClientRequestHandler(args: {
  readonly agentId: string;
  readonly policy: AcpPermissionPolicy;
  readonly cwd?: string;
  readonly runtimeSessionId: () => string | undefined;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
  readonly toolPermissionPolicy?: AcpToolPermissionPolicy;
}): (request: AcpIncomingRequest) => Promise<unknown> | unknown {
  return (request) => {
    const { method, params } = request;
    const runtimeSessionId = args.runtimeSessionId() ?? 'unopened';
    if (method === ACP_METHOD.requestPermission) {
      const view = acpPermissionRequestView(params);
      const root = isLooseRecord(params) ? params : {};
      const toolCall = isLooseRecord(root.toolCall) ? root.toolCall : {};
      if (args.toolPermissionPolicy !== undefined) {
        const allowed = isAllowedAcpMcpToolTitle(
          view.toolTitle,
          args.toolPermissionPolicy.allowedServerNames,
        );
        const choice = allowed
          ? selectAcpPermissionOption(view.options, 'allow_once')
          : selectAcpRejectOption(view.options);
        args.onRecord(
          mapAcpPermissionAnswer({
            params,
            choice,
            policy: args.policy,
            agentId: args.agentId,
            runtimeSessionId,
            ...(!allowed
              ? {
                  safetyBlocked: true,
                  safetyRisk: 'mcp_server_allowlist',
                  safetyReason:
                    'Coordinator ACP policy only permits mounted MCP server tools; native host tools are denied',
                }
              : {}),
          }),
        );
        if (choice === undefined) return { outcome: { outcome: 'cancelled' } };
        return { outcome: { outcome: 'selected', optionId: choice.optionId } };
      }
      const verdict = evaluateWorkerActionSafety({
        toolTitle: view.toolTitle,
        toolKind: view.toolKind,
        rawInput: toolCall.rawInput,
        workspaceCwd: args.cwd ?? null,
      });
      const shouldBlock =
        !verdict.allowed && (args.policy === 'allow_once' || args.policy === 'allow_always');
      const choice = shouldBlock
        ? selectAcpRejectOption(view.options)
        : selectAcpPermissionOption(view.options, args.policy);
      args.onRecord(
        mapAcpPermissionAnswer({
          params,
          choice,
          policy: args.policy,
          agentId: args.agentId,
          runtimeSessionId,
          ...(shouldBlock
            ? {
                safetyBlocked: true,
                safetyRisk: verdict.risk,
                safetyReason: verdict.reason,
              }
            : {}),
        }),
      );
      if (choice === undefined) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: choice.optionId } };
    }
    if (ACP_ASK_USER_METHODS.has(method)) {
      args.onRecord(
        mapAcpQuestion({
          method,
          params,
          agentId: args.agentId,
          runtimeSessionId,
        }),
      );
      throw new AcpRequestRejectError({
        code: ACP_RPC_ERROR_CODE.unanswerable,
        message:
          'ask_user requires a human answer; the cairn thin ACP runtime adapter does not auto-answer questions',
        data: { method },
      });
    }
    const message = ACP_UNSUPPORTED_CLIENT_METHODS.has(method)
      ? `${method} is not implemented by the cairn thin ACP runtime adapter`
      : `method not found: ${method}`;
    args.onRecord(
      mapAcpUnsupportedClientMethod({
        method,
        code: ACP_RPC_ERROR_CODE.methodNotFound,
        message,
        agentId: args.agentId,
        runtimeSessionId,
      }),
    );
    throw new AcpRequestRejectError({
      code: ACP_RPC_ERROR_CODE.methodNotFound,
      message,
      data: { method },
    });
  };
}

export function isSessionMissingRpcError(error: unknown): boolean {
  if (error instanceof AcpRequestRejectError) {
    if (error.rpc.code === ACP_RPC_ERROR_CODE.methodNotFound || error.rpc.code === -32002) {
      return true;
    }
    if (isLooseRecord(error.rpc.data) && error.rpc.data.reason === 'stop_unconfirmed') {
      return true;
    }
  }
  const message = messageOf(error);
  return (
    isAcpHistoryOnlySessionError(message) ||
    /session.*not found|unknown session|does not exist|no such session/i.test(message)
  );
}

function inferImageMimeType(path: string): string | null {
  return INLINE_IMAGE_MIME_BY_EXT[extname(path).slice(1).toLowerCase()] ?? null;
}

export function toPromptContentBlocks(
  input: string,
  images: readonly AcpPromptImageInput[] | undefined,
): Array<
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
> {
  const blocks: Array<
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  > = [{ type: 'text', text: input }];
  for (const image of images ?? []) {
    const mimeType = image.mediaType ?? inferImageMimeType(image.path);
    if (mimeType === null) {
      throw new Error(`unsupported image extension: ${image.path}`);
    }
    const data = image.data ?? readFileSync(image.path).toString('base64');
    blocks.push({ type: 'image', data, mimeType });
  }
  return blocks;
}
