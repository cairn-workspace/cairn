import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import {
  type MachineOwnBrowserStatus,
  OWN_BROWSER_COMMANDS_MAX_CHARS,
  type OwnBrowserSetup,
  redactSecrets,
  repairOwnBrowserCommands,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { WebSocket } from 'undici';
import { childEnv } from '../child-env.js';
import { DAEMON_VERSION } from '../version.js';

const STATUS_TIMEOUT_MS = 800;
const WS_CONNECT_TIMEOUT_MS = 4_000;
const RPC_PROBE_TIMEOUT_MS = 5_000;
const RPC_PROBE_AFTER_START_TIMEOUT_MS = 12_000;
const RPC_CALL_TIMEOUT_MS = 110_000;
const DAEMON_START_POLL_MS = 150;
const DAEMON_LOCAL_START_TIMEOUT_MS = 4_000;
const DAEMON_NPX_START_TIMEOUT_MS = 15_000;
const LOG_TAIL_MAX_BYTES = 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_DAEMON_VERSION = '2.5.0';

const NOT_CONNECTED_MESSAGES = [
  /^No browser is connected\b/,
  /^The Browser MCP extension is outdated\b/,
  /^The Browser MCP extension is newer than this server\b/,
  /^The extension \S+ tried to connect but isn't allowed\b/,
  /^(?:[^\n]+ )?disconnected from Browser MCP\b/,
];
const PAIRING_MESSAGE =
  /^(?:[^\n]+: )?Click Allow in the Browser MCP extension's popup(?:\. The code is (\d{3} \d{3}))?$/;
const PAUSED_MESSAGE = /^The user paused Browser MCP\b/;
const STEP_ERROR_LINE = /^✗ step \d+: (.*?) — (.*)$/;
const RAN_LINE = /^✓ /;
const BROWSER_LIST_LINE = /^\*?\s*([A-Za-z0-9_-]+)\s+"([^"]+)"\s+[—-]\s+(.+)$/;
const TAB_COUNT_RE = /(\d+)\s+tabs?\b/i;

export interface BrowserMcpDaemonInfo {
  readonly port: number;
  readonly pid: number;
  readonly version?: string;
  readonly token: string;
}

export type BrowserMcpLogExtensionStatus = 'connected' | 'disconnected' | 'unknown';

export interface BrowserMcpLogExtensionState {
  readonly state: BrowserMcpLogExtensionStatus;
  readonly connected: boolean;
  readonly browserLabel?: string;
  readonly signature: string;
}

export interface OwnBrowserPassiveProbe {
  readonly configured: boolean;
  readonly daemonRunning: boolean;
  readonly info: BrowserMcpDaemonInfo | null;
  readonly daemonVersion?: string;
  readonly extensionState: BrowserMcpLogExtensionStatus;
  readonly extensionConnected: boolean;
  readonly browserLabel?: string;
  readonly fingerprint: string;
}

export interface BrowserMcpAnswer {
  readonly text: string;
  readonly isError: boolean;
}

export type OwnBrowserOutcome =
  | { readonly kind: 'done'; readonly text: string }
  | { readonly kind: 'failed'; readonly text: string; readonly ran: boolean }
  | { readonly kind: 'setup'; readonly setup: OwnBrowserSetup };

export interface BrowserListSummary {
  readonly browserCount: number;
  readonly tabCount: number;
  readonly browserLabel?: string;
}

export interface OwnBrowserController {
  status(): MachineOwnBrowserStatus | undefined;
  refresh(opts?: {
    readonly authoritative?: boolean;
    readonly startIfStopped?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<MachineOwnBrowserStatus>;
  checkNow(signal?: AbortSignal): Promise<MachineOwnBrowserStatus>;
  runCommands(
    commands: string,
    ctx: { readonly signal: AbortSignal; readonly workspaceDir?: string },
  ): Promise<OwnBrowserOutcome>;
}

export interface OwnBrowserWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: unknown) => void,
  ): void;
}

export interface OwnBrowserControllerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: (url: string) => OwnBrowserWebSocketLike;
  readonly startDaemon?: (mcpHome: string) => Promise<boolean>;
  readonly allowNpxBootstrap?: boolean;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly onStateChange?: () => void;
}

export function browserMcpHome(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  const configured = env.BROWSER_MCP_HOME?.trim();
  if (configured !== undefined && configured !== '') return configured;
  return join(homeDir ?? userInfo().homedir, '.browsermcp');
}

function sanitizeText(raw: string, token?: string): string {
  let text = raw;
  if (token !== undefined && token !== '') {
    text = text.replaceAll(token, '<REDACTED>');
  }
  return String(redactSecrets(text).value).slice(0, 4000);
}

export function readBrowserMcpDaemonInfo(mcpHome: string): BrowserMcpDaemonInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(mcpHome, 'daemon.json'), 'utf8')) as {
      port?: unknown;
      pid?: unknown;
      version?: unknown;
      token?: unknown;
    };
    if (
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      raw.port <= 0 ||
      raw.port > 65535 ||
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.token !== 'string' ||
      raw.token === ''
    ) {
      return null;
    }
    const version =
      typeof raw.version === 'string' && raw.version.trim() !== '' ? raw.version.trim() : undefined;
    return {
      port: raw.port,
      pid: raw.pid,
      ...(version !== undefined ? { version } : {}),
      token: raw.token,
    };
  } catch {
    return null;
  }
}

function readLogTail(filePath: string, maxBytes: number = LOG_TAIL_MAX_BYTES): string {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return '';
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function parseBrowserMcpLogExtensionState(
  logText: string,
  pid: number,
): BrowserMcpLogExtensionState {
  const pidTag = `[${pid}]`;
  const lines = logText.split(/\r?\n/);
  let state: BrowserMcpLogExtensionStatus = 'unknown';
  let browserLabel: string | undefined;
  let signature = `pid:${pid}:unknown`;
  for (const line of lines) {
    if (!line.includes(pidTag)) continue;
    const connMatch = /Extension\s+\S+\s+connected\s+from\s+(.+?)\s+as\s+(\S+)\s+\(/.exec(line);
    if (connMatch !== null) {
      state = 'connected';
      const browserRaw = (connMatch[1] ?? '').trim();
      const shortBrowser = browserRaw.split(/\s+/)[0] ?? '';
      browserLabel = shortBrowser !== '' ? shortBrowser.slice(0, 120) : undefined;
      signature = `connected:${connMatch[2] ?? ''}:${line.slice(0, 24)}`;
      continue;
    }
    if (line.includes('Extension disconnected')) {
      state = 'disconnected';
      browserLabel = undefined;
      signature = `disconnected:${line.slice(0, 24)}`;
    }
  }
  return {
    state,
    connected: state === 'connected',
    ...(browserLabel !== undefined ? { browserLabel } : {}),
    signature,
  };
}

export async function probeOwnBrowserPassive(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDir?: string;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  } = {},
): Promise<OwnBrowserPassiveProbe> {
  const mcpHome = browserMcpHome(options.env, options.homeDir);
  const info = readBrowserMcpDaemonInfo(mcpHome);
  const configured = existsSync(join(mcpHome, 'identity.json')) || info !== null;
  if (info === null) {
    return {
      configured,
      daemonRunning: false,
      info: null,
      extensionState: 'disconnected',
      extensionConnected: false,
      fingerprint: `stopped:${configured ? 'configured' : 'missing'}`,
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(STATUS_TIMEOUT_MS);
  const reqSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  try {
    const res = await fetchFn(`http://127.0.0.1:${info.port}/browsermcp/status`, {
      signal: reqSignal,
    });
    if (!res.ok) {
      return {
        configured,
        daemonRunning: false,
        info,
        extensionState: 'disconnected',
        extensionConnected: false,
        fingerprint: `stopped:${info.pid}:${info.port}`,
      };
    }
    const status = (await res.json()) as {
      product?: unknown;
      pid?: unknown;
      version?: unknown;
    };
    if (status.product !== 'browsermcp' || status.pid !== info.pid) {
      return {
        configured,
        daemonRunning: false,
        info,
        extensionState: 'disconnected',
        extensionConnected: false,
        fingerprint: `mismatch:${info.pid}:${String(status.pid ?? '')}`,
      };
    }
    const daemonVersion =
      typeof status.version === 'string' && status.version.trim() !== ''
        ? status.version.trim().slice(0, 32)
        : info.version?.slice(0, 32);
    const logState = parseBrowserMcpLogExtensionState(
      readLogTail(join(mcpHome, 'daemon.log')),
      info.pid,
    );
    return {
      configured,
      daemonRunning: true,
      info,
      ...(daemonVersion !== undefined ? { daemonVersion } : {}),
      extensionState: logState.state,
      extensionConnected: logState.connected,
      ...(logState.browserLabel !== undefined ? { browserLabel: logState.browserLabel } : {}),
      fingerprint: `running:${info.pid}:${info.port}:${daemonVersion ?? ''}:${logState.signature}`,
    };
  } catch {
    return {
      configured,
      daemonRunning: false,
      info,
      extensionState: 'disconnected',
      extensionConnected: false,
      fingerprint: `stopped:${info.pid}:${info.port}`,
    };
  }
}

function setupOfMessage(message: string): OwnBrowserSetup | null {
  const trimmed = message.trim();
  const pairing = PAIRING_MESSAGE.exec(trimmed);
  if (pairing !== null) return { state: 'pairing', code: pairing[1] ?? null };
  if (PAUSED_MESSAGE.test(trimmed)) return { state: 'paused' };
  if (NOT_CONNECTED_MESSAGES.some((pattern) => pattern.test(trimmed))) {
    return { state: 'not-connected' };
  }
  return null;
}

export function classifyOwnBrowserAnswer(answer: BrowserMcpAnswer): OwnBrowserOutcome {
  if (!answer.isError) return { kind: 'done', text: answer.text };
  const lines = answer.text.split('\n');
  const direct = lines.map(setupOfMessage);
  if (direct.length > 0 && direct.every((setup) => setup !== null)) {
    const pairing = direct.find((setup) => setup?.state === 'pairing');
    return { kind: 'setup', setup: pairing ?? (direct[0] as OwnBrowserSetup) };
  }
  const ran = lines.some((line) => RAN_LINE.test(line));
  for (const line of lines) {
    const step = STEP_ERROR_LINE.exec(line);
    const setup = step === null ? null : setupOfMessage(step[2] ?? '');
    if (setup !== null && !ran) return { kind: 'setup', setup };
  }
  return { kind: 'failed', text: answer.text, ran };
}

export function parseBrowserListSummary(text: string): BrowserListSummary {
  let browserCount = 0;
  let tabCount = 0;
  let defaultLabel: string | undefined;
  let firstLabel: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('✓')) continue;
    const match = BROWSER_LIST_LINE.exec(line);
    if (match === null) continue;
    browserCount += 1;
    const label = (match[2] ?? '').trim().slice(0, 120);
    const rest = match[3] ?? '';
    const tabsMatch = TAB_COUNT_RE.exec(rest);
    if (tabsMatch !== null) {
      tabCount += Number(tabsMatch[1]);
    }
    if (label !== '' && firstLabel === undefined) firstLabel = label;
    if (label !== '' && line.startsWith('*')) defaultLabel = label;
  }
  const browserLabel = defaultLabel ?? firstLabel;
  return {
    browserCount,
    tabCount,
    ...(browserLabel !== undefined ? { browserLabel } : {}),
  };
}

function isInsideWorkspace(workspaceDir: string | undefined, targetPath: unknown): boolean {
  if (workspaceDir === undefined || typeof targetPath !== 'string' || targetPath.trim() === '') {
    return false;
  }
  const root = normalize(resolve(workspaceDir));
  const candidate = normalize(resolve(root, targetPath));
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function parseWsData(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  if (ev !== null && typeof ev === 'object' && 'data' in ev) {
    const data = (ev as { data: unknown }).data;
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) {
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    }
  }
  return '';
}

function openNativeWebSocket(url: string): OwnBrowserWebSocketLike {
  const socket = new WebSocket(url);
  return {
    get readyState() {
      return socket.readyState;
    },
    send(data: string) {
      socket.send(data);
    },
    close() {
      socket.close();
    },
    addEventListener(type, listener) {
      if (type === 'open') {
        socket.addEventListener('open', (event) => listener(event));
      } else if (type === 'close') {
        socket.addEventListener('close', (event) => listener(event));
      } else if (type === 'error') {
        socket.addEventListener('error', (event) => listener(event));
      } else {
        socket.addEventListener('message', (event) => listener(event));
      }
    },
  };
}

export async function callBrowserMcpDaemon(
  info: BrowserMcpDaemonInfo,
  commands: string,
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly workspaceDir?: string;
    readonly createWebSocket?: (url: string) => OwnBrowserWebSocketLike;
  },
): Promise<BrowserMcpAnswer> {
  const wsUrl = `ws://127.0.0.1:${info.port}/client?token=${encodeURIComponent(info.token)}`;
  const createWs = options.createWebSocket ?? openNativeWebSocket;
  let ws: OwnBrowserWebSocketLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;

  try {
    return await new Promise<BrowserMcpAnswer>((resolveAnswer, rejectAnswer) => {
      let settled = false;
      let rpcSent = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (abortListener && options.signal) {
          options.signal.removeEventListener('abort', abortListener);
        }
        fn();
      };
      const fail = (err: unknown) => {
        const msg = sanitizeText(err instanceof Error ? err.message : String(err), info.token);
        finish(() => rejectAnswer(new Error(msg || 'Browser MCP call failed')));
      };

      if (options.signal?.aborted) {
        fail(new Error('Browser MCP call aborted'));
        return;
      }

      const deadlineMs = Math.max(WS_CONNECT_TIMEOUT_MS, options.timeoutMs);
      timer = setTimeout(() => fail(new Error('Browser MCP call timed out')), deadlineMs);
      timer.unref?.();

      if (options.signal) {
        abortListener = () => fail(new Error('Browser MCP call aborted'));
        options.signal.addEventListener('abort', abortListener, { once: true });
      }

      try {
        ws = createWs(wsUrl);
      } catch (error) {
        fail(error);
        return;
      }

      ws.addEventListener('open', () => {
        try {
          ws?.send(
            JSON.stringify({
              type: 'hello',
              protocol: DEFAULT_PROTOCOL_VERSION,
              version: info.version ?? DEFAULT_DAEMON_VERSION,
              client: { name: 'cairn', version: DAEMON_VERSION },
              capabilities: [],
              pid: process.pid,
              extensionIds: [],
            }),
          );
        } catch (error) {
          fail(error);
        }
      });

      ws.addEventListener('message', (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(parseWsData(event)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'welcome' && !rpcSent) {
          rpcSent = true;
          try {
            ws?.send(
              JSON.stringify({
                id: 1,
                method: 'tools/call',
                params: { name: 'browser', arguments: { commands } },
              }),
            );
          } catch (error) {
            fail(error);
          }
          return;
        }
        if (typeof msg.id === 'number' && typeof msg.method === 'string') {
          const params =
            msg.params !== null && typeof msg.params === 'object'
              ? (msg.params as Record<string, unknown>)
              : {};
          if (
            (msg.method === 'readFile' || msg.method === 'writeFile') &&
            !isInsideWorkspace(options.workspaceDir, params.path)
          ) {
            ws?.send(
              JSON.stringify({
                id: msg.id,
                error: { message: 'File access outside the task workspace is refused' },
              }),
            );
            return;
          }
          ws?.send(
            JSON.stringify({
              id: msg.id,
              error: { message: `Unsupported client RPC: ${msg.method}` },
            }),
          );
          return;
        }
        if (msg.id === 1) {
          if (msg.error !== undefined && msg.error !== null) {
            const errObj = msg.error as { message?: unknown };
            const errText = typeof errObj.message === 'string' ? errObj.message : String(msg.error);
            finish(() =>
              resolveAnswer({
                text: sanitizeText(errText, info.token),
                isError: true,
              }),
            );
            return;
          }
          const result = (msg.result ?? {}) as {
            isError?: unknown;
            content?: ReadonlyArray<{ type?: unknown; text?: unknown }>;
          };
          const parts = Array.isArray(result.content) ? result.content : [];
          const text = parts
            .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
            .filter((part) => part !== '')
            .join('\n')
            .trim();
          finish(() =>
            resolveAnswer({
              text: sanitizeText(text, info.token),
              isError: result.isError === true,
            }),
          );
        }
      });

      ws.addEventListener('error', (event) => {
        const message =
          event !== null && typeof event === 'object' && 'message' in event
            ? String((event as { message: unknown }).message)
            : 'Browser MCP connection error';
        fail(new Error(message));
      });

      ws.addEventListener('close', () => {
        fail(new Error('Browser MCP connection closed before replying'));
      });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abortListener && options.signal) {
      options.signal.removeEventListener('abort', abortListener);
    }
    try {
      ws?.close();
    } catch {}
  }
}

function findCachedDaemonEntry(env: NodeJS.ProcessEnv, homeDir: string): string | null {
  const override = env.CAIRN_BROWSER_MCP_DAEMON?.trim();
  if (override !== undefined && override !== '' && existsSync(override)) {
    return override;
  }
  const npxRoot = join(homeDir, '.npm', '_npx');
  if (!existsSync(npxRoot)) return null;
  let bestPath: string | null = null;
  let bestMtime = -1;
  try {
    for (const entry of readdirSync(npxRoot)) {
      const candidate = join(
        npxRoot,
        entry,
        'node_modules',
        '@browsermcp',
        'mcp',
        'dist',
        'daemon.js',
      );
      if (!existsSync(candidate)) continue;
      const mtime = statSync(candidate).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    }
  } catch {
    return null;
  }
  return bestPath;
}

async function waitForDaemonReady(
  probe: () => Promise<OwnBrowserPassiveProbe>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const state = await probe();
    if (state.daemonRunning) return true;
    await new Promise((r) => setTimeout(r, DAEMON_START_POLL_MS));
  }
  return false;
}

export async function tryStartBrowserMcpDaemon(options: {
  readonly mcpHome: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowNpxBootstrap?: boolean;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? userInfo().homedir;
  const probe = () =>
    probeOwnBrowserPassive({
      env: { ...env, BROWSER_MCP_HOME: options.mcpHome },
      homeDir,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });
  const cachedEntry = findCachedDaemonEntry(env, homeDir);
  if (cachedEntry !== null) {
    try {
      const child = spawn(nodeExecPath(), [cachedEntry], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: childEnv({ BROWSER_MCP_HOME: options.mcpHome }),
      });
      child.unref();
      if (await waitForDaemonReady(probe, DAEMON_LOCAL_START_TIMEOUT_MS, options.signal)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  if (options.allowNpxBootstrap === false) return false;
  let npxChild: ReturnType<typeof spawn> | undefined;
  try {
    npxChild = spawn('npx', ['-y', '@browsermcp/mcp@latest'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      env: childEnv({ BROWSER_MCP_HOME: options.mcpHome }),
    });
    const initPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'cairn', version: DAEMON_VERSION },
      },
    });
    npxChild.stdin?.write(`${initPayload}\n`);
    const ready = await waitForDaemonReady(probe, DAEMON_NPX_START_TIMEOUT_MS, options.signal);
    return ready;
  } catch {
    return false;
  } finally {
    try {
      npxChild?.stdin?.end();
      npxChild?.kill();
    } catch {}
  }
}

function statusFromOutcome(
  outcome: OwnBrowserOutcome,
  info: BrowserMcpDaemonInfo,
  checkedAt: number,
  daemonVersion?: string,
): MachineOwnBrowserStatus {
  const version = daemonVersion ?? info.version?.slice(0, 32);
  const base = {
    layer: 'authoritative' as const,
    daemonRunning: true,
    ...(version !== undefined ? { daemonVersion: version } : {}),
    checkedAt,
  };
  if (outcome.kind === 'done') {
    const summary = parseBrowserListSummary(outcome.text);
    if (summary.browserCount === 0) {
      return {
        ...base,
        state: 'not-connected',
        browserCount: 0,
        tabCount: 0,
        reason: 'no-extension',
      };
    }
    return {
      ...base,
      state: 'connected',
      browserCount: summary.browserCount,
      tabCount: summary.tabCount,
      ...(summary.browserLabel !== undefined ? { browserLabel: summary.browserLabel } : {}),
    };
  }
  if (outcome.kind === 'setup') {
    if (outcome.setup.state === 'pairing') {
      return {
        ...base,
        state: 'pairing',
        ...(outcome.setup.code !== null ? { pairingCode: outcome.setup.code } : {}),
      };
    }
    if (outcome.setup.state === 'paused') {
      return { ...base, state: 'paused' };
    }
    return { ...base, state: 'not-connected', reason: 'no-extension' };
  }
  return {
    ...base,
    state: 'not-connected',
    reason: sanitizeText(outcome.text, info.token).slice(0, 300) || 'probe-failed',
  };
}

function statusChanged(
  prev: MachineOwnBrowserStatus | undefined,
  next: MachineOwnBrowserStatus,
): boolean {
  if (prev === undefined) return true;
  return (
    prev.state !== next.state ||
    prev.daemonRunning !== next.daemonRunning ||
    prev.daemonVersion !== next.daemonVersion ||
    prev.browserCount !== next.browserCount ||
    prev.tabCount !== next.tabCount ||
    prev.browserLabel !== next.browserLabel ||
    prev.pairingCode !== next.pairingCode ||
    prev.reason !== next.reason
  );
}

export function createOwnBrowserController(
  options: OwnBrowserControllerOptions = {},
): OwnBrowserController {
  const now = options.now ?? Date.now;
  let lastStatus: MachineOwnBrowserStatus | undefined;
  let lastAuthFingerprint: string | null = null;
  let lastAuthStatus: MachineOwnBrowserStatus | undefined;
  let inFlight: Promise<MachineOwnBrowserStatus> | null = null;

  const setStatus = (next: MachineOwnBrowserStatus, notify: boolean): MachineOwnBrowserStatus => {
    const changed = statusChanged(lastStatus, next);
    lastStatus = next;
    if (notify && changed) {
      options.onStateChange?.();
    }
    return next;
  };

  const runRefresh = async (opts?: {
    readonly authoritative?: boolean;
    readonly startIfStopped?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<MachineOwnBrowserStatus> => {
    const env = options.env ?? process.env;
    const mcpHome = browserMcpHome(env, options.homeDir);
    let passive = await probeOwnBrowserPassive({
      env,
      homeDir: options.homeDir,
      fetchImpl: options.fetchImpl,
      signal: opts?.signal,
    });
    let startedDaemon = false;
    if (!passive.daemonRunning && opts?.startIfStopped) {
      const starter =
        options.startDaemon ??
        ((home) =>
          tryStartBrowserMcpDaemon({
            mcpHome: home,
            env,
            homeDir: options.homeDir,
            fetchImpl: options.fetchImpl,
            allowNpxBootstrap: options.allowNpxBootstrap,
            signal: opts.signal,
          }));
      startedDaemon = await starter(mcpHome);
      if (startedDaemon) {
        passive = await probeOwnBrowserPassive({
          env,
          homeDir: options.homeDir,
          fetchImpl: options.fetchImpl,
          signal: opts.signal,
        });
      }
    }

    const checkedAt = now();
    if (!passive.daemonRunning || passive.info === null) {
      lastAuthFingerprint = null;
      lastAuthStatus = undefined;
      return setStatus(
        {
          state: 'not-connected',
          layer: 'passive',
          daemonRunning: false,
          reason: passive.configured ? 'daemon-stopped' : 'not-installed',
          checkedAt,
        },
        opts?.authoritative === true,
      );
    }

    if (!opts?.authoritative && passive.extensionState === 'disconnected') {
      lastAuthFingerprint = null;
      lastAuthStatus = undefined;
      return setStatus(
        {
          state: 'not-connected',
          layer: 'passive',
          daemonRunning: true,
          ...(passive.daemonVersion !== undefined ? { daemonVersion: passive.daemonVersion } : {}),
          reason: 'no-extension',
          checkedAt,
        },
        false,
      );
    }

    if (
      !opts?.authoritative &&
      lastAuthFingerprint === passive.fingerprint &&
      lastAuthStatus !== undefined
    ) {
      return lastAuthStatus;
    }

    try {
      const answer = await callBrowserMcpDaemon(passive.info, 'browser list', {
        timeoutMs: startedDaemon ? RPC_PROBE_AFTER_START_TIMEOUT_MS : RPC_PROBE_TIMEOUT_MS,
        signal: opts?.signal,
        createWebSocket: options.createWebSocket,
      });
      const outcome = classifyOwnBrowserAnswer(answer);
      const next = statusFromOutcome(outcome, passive.info, now(), passive.daemonVersion);
      lastAuthFingerprint = passive.fingerprint;
      lastAuthStatus = next;
      return setStatus(next, opts?.authoritative === true);
    } catch (error) {
      options.log?.(
        `own-browser probe failed: ${sanitizeText(error instanceof Error ? error.message : String(error), passive.info.token)}`,
      );
      lastAuthFingerprint = null;
      lastAuthStatus = undefined;
      return setStatus(
        {
          state: 'not-connected',
          layer: 'authoritative',
          daemonRunning: true,
          ...(passive.daemonVersion !== undefined ? { daemonVersion: passive.daemonVersion } : {}),
          reason: 'probe-failed',
          checkedAt: now(),
        },
        opts?.authoritative === true,
      );
    }
  };

  const refresh: OwnBrowserController['refresh'] = async (opts) => {
    if (inFlight !== null && !opts?.authoritative) {
      return inFlight;
    }
    const promise = runRefresh(opts).finally(() => {
      if (inFlight === promise) inFlight = null;
    });
    inFlight = promise;
    return promise;
  };

  return {
    status: () => lastStatus,
    refresh,
    checkNow: async (signal) => refresh({ authoritative: true, startIfStopped: true, signal }),
    async runCommands(commands, ctx) {
      const repaired = repairOwnBrowserCommands(commands);
      if (repaired.trim() === '') {
        return { kind: 'failed', text: 'commands must be a non-empty string', ran: false };
      }
      if (repaired.length > OWN_BROWSER_COMMANDS_MAX_CHARS) {
        return {
          kind: 'failed',
          text: `commands exceed maximum length (${OWN_BROWSER_COMMANDS_MAX_CHARS})`,
          ran: false,
        };
      }
      const env = options.env ?? process.env;
      const mcpHome = browserMcpHome(env, options.homeDir);
      let passive = await probeOwnBrowserPassive({
        env,
        homeDir: options.homeDir,
        fetchImpl: options.fetchImpl,
        signal: ctx.signal,
      });
      if (!passive.daemonRunning) {
        const starter =
          options.startDaemon ??
          ((home) =>
            tryStartBrowserMcpDaemon({
              mcpHome: home,
              env,
              homeDir: options.homeDir,
              fetchImpl: options.fetchImpl,
              allowNpxBootstrap: options.allowNpxBootstrap,
              signal: ctx.signal,
            }));
        const started = await starter(mcpHome);
        if (started) {
          passive = await probeOwnBrowserPassive({
            env,
            homeDir: options.homeDir,
            fetchImpl: options.fetchImpl,
            signal: ctx.signal,
          });
        }
      }
      if (!passive.daemonRunning || passive.info === null) {
        setStatus(
          {
            state: 'not-connected',
            layer: 'authoritative',
            daemonRunning: false,
            reason: passive.configured ? 'daemon-stopped' : 'not-installed',
            checkedAt: now(),
          },
          true,
        );
        return { kind: 'setup', setup: { state: 'not-connected' } };
      }
      try {
        const answer = await callBrowserMcpDaemon(passive.info, repaired, {
          timeoutMs: RPC_CALL_TIMEOUT_MS,
          signal: ctx.signal,
          workspaceDir: ctx.workspaceDir,
          createWebSocket: options.createWebSocket,
        });
        const outcome = classifyOwnBrowserAnswer(answer);
        if (outcome.kind === 'setup') {
          lastAuthFingerprint = null;
          lastAuthStatus = undefined;
          setStatus(statusFromOutcome(outcome, passive.info, now(), passive.daemonVersion), true);
        } else if (outcome.kind === 'done' && lastStatus?.state !== 'connected') {
          setStatus(
            {
              state: 'connected',
              layer: 'authoritative',
              daemonRunning: true,
              ...(passive.daemonVersion !== undefined
                ? { daemonVersion: passive.daemonVersion }
                : {}),
              checkedAt: now(),
            },
            true,
          );
        }
        return outcome;
      } catch (error) {
        const message = sanitizeText(
          error instanceof Error ? error.message : String(error),
          passive.info.token,
        );
        return { kind: 'failed', text: message || 'Browser MCP call failed', ran: false };
      }
    },
  };
}
