import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCAL_API_DIR_NAME, LOCAL_API_URL_FILE } from '../../protocol/local-api.js';
import { ACCESS_TOKEN_FILE_NAME, parseAccessTokenFile } from '../../tools/access-token-file.js';
import { BRAND, ENV_VARS } from '../../ui-tokens/brand.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';

export interface SshTargetSpec {
  readonly user: string | null;
  readonly host: string;
  readonly port: number;
  readonly serverPort: number;
}

export interface ResolvedTaskTarget {
  readonly transport: 'http' | 'socket' | 'ssh';
  readonly baseUrl: string;
  readonly socketPath?: string;
  readonly ssh?: SshTargetSpec;
  readonly token: string | null;
  readonly relayKey?: string;
  readonly homeDir: string;
  readonly display: string;
}

export interface ResolveTargetInput {
  readonly homeFlag?: string;
  readonly hostFlag?: string;
  readonly env: NodeJS.ProcessEnv;
}

const DEFAULT_SERVER_PORT = 8787;
const DEFAULT_SSH_PORT = 22;
const DEFAULT_HTTP_BASE = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readAccessTokenFromHome(homeDir: string): string | null {
  try {
    return parseAccessTokenFile(readFileSync(join(homeDir, ACCESS_TOKEN_FILE_NAME), 'utf8'));
  } catch {
    return null;
  }
}

function readServerUrlFromHome(homeDir: string): string | null {
  try {
    const raw = readFileSync(join(homeDir, LOCAL_API_DIR_NAME, LOCAL_API_URL_FILE), 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function parsePairingUrl(url: URL, homeDir: string, envToken: string | null): ResolvedTaskTarget {
  const serverParam =
    nonEmpty(url.searchParams.get('server') ?? undefined) ??
    nonEmpty(url.searchParams.get('relay') ?? undefined) ??
    nonEmpty(url.searchParams.get('url') ?? undefined);
  const tokenParam =
    nonEmpty(url.searchParams.get('token') ?? undefined) ??
    nonEmpty(url.searchParams.get('accessToken') ?? undefined);
  const relayKey =
    nonEmpty(url.searchParams.get('relayKey') ?? undefined) ??
    nonEmpty(url.searchParams.get('key') ?? undefined) ??
    nonEmpty(url.searchParams.get('pub') ?? undefined);
  const baseRaw =
    serverParam ?? (url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '');
  if (!baseRaw) {
    throw new TaskCliError(
      'Pairing URL is missing a server or relay target.',
      TASK_CLI_EXIT.usage,
      'INVALID_TARGET',
    );
  }
  const normalizedBase = stripTrailingSlash(
    baseRaw.startsWith('ws://')
      ? `http://${baseRaw.slice(5)}`
      : baseRaw.startsWith('wss://')
        ? `https://${baseRaw.slice(6)}`
        : baseRaw,
  );
  let parsedBase: URL;
  try {
    parsedBase = new URL(normalizedBase);
  } catch {
    throw new TaskCliError(
      `Invalid pairing server URL: ${baseRaw}`,
      TASK_CLI_EXIT.usage,
      'INVALID_TARGET',
    );
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new TaskCliError(
      `Invalid pairing server URL: ${baseRaw}`,
      TASK_CLI_EXIT.usage,
      'INVALID_TARGET',
    );
  }
  return {
    transport: 'http',
    baseUrl: normalizedBase,
    token: tokenParam ?? envToken ?? readAccessTokenFromHome(homeDir),
    ...(relayKey !== undefined ? { relayKey } : {}),
    homeDir,
    display: normalizedBase,
  };
}

function parseHostTarget(
  rawHost: string,
  homeDir: string,
  envToken: string | null,
): ResolvedTaskTarget {
  const trimmed = rawHost.trim();
  if (!trimmed) {
    throw new TaskCliError('Host target cannot be empty.', TASK_CLI_EXIT.usage, 'INVALID_TARGET');
  }
  const token = envToken ?? readAccessTokenFromHome(homeDir);
  if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
    const pipePath = trimmed.replaceAll('/', '\\');
    return {
      transport: 'socket',
      baseUrl: 'http://localhost',
      socketPath: pipePath,
      token,
      homeDir,
      display: pipePath,
    };
  }
  if (trimmed.startsWith('npipe://')) {
    const pipePath = trimmed.slice('npipe://'.length).replaceAll('/', '\\');
    if (!pipePath) {
      throw new TaskCliError('Named pipe path is empty.', TASK_CLI_EXIT.usage, 'INVALID_TARGET');
    }
    return {
      transport: 'socket',
      baseUrl: 'http://localhost',
      socketPath: pipePath,
      token,
      homeDir,
      display: pipePath,
    };
  }
  if (trimmed.startsWith('unix://') || trimmed.startsWith('unix:')) {
    const socketPath = trimmed.startsWith('unix://') ? trimmed.slice(7) : trimmed.slice(5);
    if (!socketPath) {
      throw new TaskCliError('Unix socket path is empty.', TASK_CLI_EXIT.usage, 'INVALID_TARGET');
    }
    return {
      transport: 'socket',
      baseUrl: 'http://localhost',
      socketPath,
      token,
      homeDir,
      display: `unix://${socketPath}`,
    };
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('.sock')) {
    return {
      transport: 'socket',
      baseUrl: 'http://localhost',
      socketPath: trimmed,
      token,
      homeDir,
      display: `unix://${trimmed}`,
    };
  }
  if (trimmed.startsWith('ssh://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TaskCliError(
        `Invalid SSH target: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    if (!parsed.hostname) {
      throw new TaskCliError(
        `SSH target is missing hostname: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : DEFAULT_SSH_PORT;
    const rawServerPort = parsed.searchParams.get('serverPort');
    const serverPort =
      rawServerPort && /^\d+$/.test(rawServerPort)
        ? Number.parseInt(rawServerPort, 10)
        : DEFAULT_SERVER_PORT;
    let decodedUser: string | null = null;
    if (parsed.username) {
      try {
        decodedUser = decodeURIComponent(parsed.username);
      } catch {
        throw new TaskCliError(
          `Invalid SSH target username encoding: ${trimmed}`,
          TASK_CLI_EXIT.usage,
          'INVALID_TARGET',
        );
      }
    }
    const ssh: SshTargetSpec = {
      user: decodedUser,
      host: parsed.hostname,
      port: Number.isFinite(port) && port > 0 ? port : DEFAULT_SSH_PORT,
      serverPort: Number.isFinite(serverPort) && serverPort > 0 ? serverPort : DEFAULT_SERVER_PORT,
    };
    return {
      transport: 'ssh',
      baseUrl: `http://127.0.0.1:${ssh.serverPort}`,
      ssh,
      token,
      homeDir,
      display: trimmed,
    };
  }
  if (trimmed.startsWith('cairn://') || trimmed.startsWith('paseo://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TaskCliError(
        `Invalid pairing URL: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    return parsePairingUrl(parsed, homeDir, envToken);
  }
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TaskCliError(
        `Invalid WebSocket target: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    const baseUrl = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`;
    return { transport: 'http', baseUrl, token, homeDir, display: baseUrl };
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TaskCliError(
        `Invalid HTTP target: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    if (
      parsed.pathname.includes('/pair') ||
      parsed.searchParams.has('relay') ||
      parsed.searchParams.has('relayKey')
    ) {
      return parsePairingUrl(parsed, homeDir, envToken);
    }
    const baseUrl = stripTrailingSlash(
      `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`,
    );
    return { transport: 'http', baseUrl, token, homeDir, display: baseUrl };
  }
  if (/^[^/\s]+:\d+$/.test(trimmed) || /^[A-Za-z0-9.-]+$/.test(trimmed)) {
    const baseUrl = `${trimmed.endsWith(':443') ? 'https' : 'http'}://${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new TaskCliError(
        `Invalid HTTP target: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    if (!parsed.hostname) {
      throw new TaskCliError(
        `Invalid HTTP target: ${trimmed}`,
        TASK_CLI_EXIT.usage,
        'INVALID_TARGET',
      );
    }
    return { transport: 'http', baseUrl, token, homeDir, display: baseUrl };
  }
  throw new TaskCliError(
    `Unsupported target format: ${trimmed}`,
    TASK_CLI_EXIT.usage,
    'INVALID_TARGET',
  );
}

export function resolveTaskTarget(input: ResolveTargetInput): ResolvedTaskTarget {
  if (input.homeFlag !== undefined && input.homeFlag.trim() === '') {
    throw new TaskCliError(
      '--home requires a non-empty value.',
      TASK_CLI_EXIT.usage,
      'INVALID_TARGET',
    );
  }
  if (input.hostFlag !== undefined && input.hostFlag.trim() === '') {
    throw new TaskCliError(
      '--host requires a non-empty value.',
      TASK_CLI_EXIT.usage,
      'INVALID_TARGET',
    );
  }
  const flagHome = nonEmpty(input.homeFlag);
  const flagHost = nonEmpty(input.hostFlag);
  const envHome = nonEmpty(input.env[ENV_VARS.home]);
  const envHost = nonEmpty(input.env[ENV_VARS.host]);
  const hasHome = flagHome !== undefined || envHome !== undefined;
  const hasHost = flagHost !== undefined || envHost !== undefined;

  if (hasHome && hasHost) {
    throw new TaskCliError(
      'TARGET_AMBIGUOUS: Cannot combine --home / CAIRN_HOME with --host / CAIRN_HOST.',
      TASK_CLI_EXIT.usage,
      'TARGET_AMBIGUOUS',
    );
  }

  const defaultHome = resolve(join(homedir(), BRAND.homeDirName));
  const envToken =
    nonEmpty(input.env[ENV_VARS.token]) ?? nonEmpty(input.env[ENV_VARS.apiKey]) ?? null;

  if (hasHost) {
    return parseHostTarget(flagHost ?? envHost ?? '', defaultHome, envToken);
  }

  const homeDir = resolve(flagHome ?? envHome ?? defaultHome);
  const baseUrl = stripTrailingSlash(
    nonEmpty(input.env[ENV_VARS.server]) ?? readServerUrlFromHome(homeDir) ?? DEFAULT_HTTP_BASE,
  );
  return {
    transport: 'http',
    baseUrl,
    token: envToken ?? readAccessTokenFromHome(homeDir),
    homeDir,
    display: baseUrl,
  };
}
