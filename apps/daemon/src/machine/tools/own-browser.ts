import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  formatOwnBrowserSetup,
  OWN_BROWSER_COMMANDS_MAX_CHARS,
  type OwnBrowserStatus,
  redactSecrets,
} from '@cairn/shared';

const DAEMON_LOG_TAIL_BYTES = 1024 * 1024;
const STATUS_TIMEOUT_MS = 1500;
const WS_PROBE_TIMEOUT_MS = 4000;
const WS_CALL_TIMEOUT_MS = 60_000;
const PAIRING_CODE_PATTERN = /\b(\d{3} \d{3})\b/;

export interface BrowserMcpDaemonInfo {
  readonly port: number;
  readonly pid: number;
  readonly version: string;
  readonly token: string;
}

export type PassiveLogHint = 'connected' | 'disconnected' | 'pairing' | 'unknown';

export interface PassiveCheckResult {
  readonly info: BrowserMcpDaemonInfo | null;
  readonly daemonReachable: boolean;
  readonly logHint: PassiveLogHint;
  readonly fingerprint: string;
}

export interface OwnBrowserWsLike {
  readonly readyState?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface OwnBrowserProbeDeps {
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: (url: string) => OwnBrowserWsLike;
  readonly now?: () => number;
}

export function redactOwnBrowserToken(text: string, token?: string): string {
  let out = text;
  if (token !== undefined && token.length > 0) {
    out = out.split(token).join('[REDACTED]');
    const encoded = encodeURIComponent(token);
    if (encoded !== token) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/token=[^&\s"']+/gi, 'token=[REDACTED]');
  return String(redactSecrets(out).value);
}

export function readBrowserMcpDaemonInfo(homeDir: string = homedir()): BrowserMcpDaemonInfo | null {
  try {
    const raw = readFileSync(join(homeDir, '.browsermcp', 'daemon.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.port !== 'number' ||
      !Number.isInteger(rec.port) ||
      rec.port <= 0 ||
      rec.port > 65535 ||
      typeof rec.pid !== 'number' ||
      !Number.isInteger(rec.pid) ||
      rec.pid <= 0 ||
      typeof rec.version !== 'string' ||
      rec.version.length === 0 ||
      typeof rec.token !== 'string' ||
      rec.token.length === 0
    ) {
      return null;
    }
    return { port: rec.port, pid: rec.pid, version: rec.version, token: rec.token };
  } catch {
    return null;
  }
}

export function readPidScopedLogTail(
  logPath: string,
  pid: number,
  maxBytes: number = DAEMON_LOG_TAIL_BYTES,
): { readonly hint: PassiveLogHint; readonly size: number; readonly mtimeMs: number } {
  let fd: number | undefined;
  try {
    const st = statSync(logPath);
    const size = st.size;
    const mtimeMs = Math.trunc(st.mtimeMs);
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return { hint: 'unknown', size, mtimeMs };
    fd = openSync(logPath, 'r');
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    const pidTag = `[${pid}]`;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line === undefined || !line.includes(pidTag)) continue;
      if (/Extension disconnected/i.test(line)) return { hint: 'disconnected', size, mtimeMs };
      if (/Extension\b.*\bconnected/i.test(line)) {
        return { hint: /pairing pending/i.test(line) ? 'pairing' : 'connected', size, mtimeMs };
      }
    }
    return { hint: 'unknown', size, mtimeMs };
  } catch {
    return { hint: 'unknown', size: 0, mtimeMs: 0 };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export async function runPassiveOwnBrowserCheck(
  deps: OwnBrowserProbeDeps = {},
): Promise<PassiveCheckResult> {
  const homeDir = deps.homeDir ?? homedir();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const info = readBrowserMcpDaemonInfo(homeDir);
  if (info === null) {
    return { info: null, daemonReachable: false, logHint: 'unknown', fingerprint: 'not_installed' };
  }
  let daemonReachable = false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${info.port}/browsermcp/status`, {
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (res.ok) {
      const body: unknown = await res.json();
      if (
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).product === 'browsermcp' &&
        (body as Record<string, unknown>).pid === info.pid
      ) {
        daemonReachable = true;
      }
    }
  } catch {
    daemonReachable = false;
  }
  if (!daemonReachable) {
    return {
      info,
      daemonReachable: false,
      logHint: 'disconnected',
      fingerprint: `unreachable:${info.pid}:${info.port}`,
    };
  }
  const logInfo = readPidScopedLogTail(join(homeDir, '.browsermcp', 'daemon.log'), info.pid);
  return {
    info,
    daemonReachable: true,
    logHint: logInfo.hint,
    fingerprint: `${info.pid}:${info.port}:${info.version}:${logInfo.hint}:${logInfo.size}:${logInfo.mtimeMs}`,
  };
}

function extractRpcText(msg: Record<string, unknown>): {
  readonly isError: boolean;
  readonly text: string;
} {
  const err = msg.error;
  if (err !== null && typeof err === 'object' && !Array.isArray(err)) {
    const errRec = err as Record<string, unknown>;
    return {
      isError: true,
      text: typeof errRec.message === 'string' ? errRec.message : JSON.stringify(errRec),
    };
  }
  const result = msg.result;
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const resRec = result as Record<string, unknown>;
    const isError = resRec.isError === true;
    const content = resRec.content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const itemRec = item as Record<string, unknown>;
          if (typeof itemRec.text === 'string') parts.push(itemRec.text);
        }
      }
      return { isError, text: parts.join('\n') };
    }
  }
  return { isError: false, text: '' };
}

export function parseBrowserListStatus(text: string, checkedAt: number): OwnBrowserStatus {
  const pairingCode = PAIRING_CODE_PATTERN.exec(text)?.[1];
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('✓'));

  let hasConnected = false;
  let hasPaused = false;
  let hasPairing = false;
  for (const line of lines) {
    if (/waiting for allow|pairing/i.test(line)) hasPairing = true;
    else if (/\bpaused\b/i.test(line)) hasPaused = true;
    else if (/\b\d+\s+tabs?\b/i.test(line)) hasConnected = true;
  }

  if (hasConnected) return { state: 'connected', checkedAt };
  if (hasPaused) return { state: 'paused', checkedAt };
  if (hasPairing) {
    return { state: 'pairing', ...(pairingCode !== undefined ? { pairingCode } : {}), checkedAt };
  }
  if (/paused browser mcp|click resume/i.test(text)) return { state: 'paused', checkedAt };
  if (/waiting for allow|click allow|pairing/i.test(text)) {
    return { state: 'pairing', ...(pairingCode !== undefined ? { pairingCode } : {}), checkedAt };
  }
  return { state: 'disconnected', checkedAt };
}

export function classifyOwnBrowserSetupGuidance(text: string): string | null {
  if (/paused browser mcp|click resume/i.test(text)) {
    return formatOwnBrowserSetup({ state: 'paused' });
  }
  if (/waiting for allow|click allow|pairing/i.test(text)) {
    const code = PAIRING_CODE_PATTERN.exec(text)?.[1] ?? null;
    return formatOwnBrowserSetup({ state: 'pairing', code });
  }
  if (/no browser is connected|extension is not|not connected/i.test(text)) {
    return formatOwnBrowserSetup({ state: 'not-connected' });
  }
  return null;
}

async function callDaemonRpc(
  info: BrowserMcpDaemonInfo,
  commands: string,
  timeoutMs: number,
  deps: OwnBrowserProbeDeps,
  signal?: AbortSignal,
): Promise<{ readonly isError: boolean; readonly text: string }> {
  const url = `ws://127.0.0.1:${info.port}/client?token=${encodeURIComponent(info.token)}`;
  const createWs =
    deps.createWebSocket ?? ((u: string) => new WebSocket(u) as unknown as OwnBrowserWsLike);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let welcomed = false;
    const ws = createWs(url);
    const cleanup = () => {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {}
    };
    const finish = (
      err: Error | null,
      value?: { readonly isError: boolean; readonly text: string },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err !== null) reject(err);
      else resolve(value ?? { isError: false, text: '' });
    };
    const onAbort = () => finish(new Error('own browser call aborted'));
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => finish(new Error('Browser MCP daemon timed out')), timeoutMs);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: 1,
          version: info.version,
          client: { name: 'cairn', version: '1.0.0' },
          capabilities: {},
          pid: process.pid,
        }),
      );
    };
    ws.onmessage = (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as Record<string, unknown>;
      if (!welcomed && msg.type === 'welcome') {
        welcomed = true;
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'browser', arguments: { commands } },
          }),
        );
        return;
      }
      if (msg.id === 1) finish(null, extractRpcText(msg));
    };
    ws.onerror = () => finish(new Error('Browser MCP WebSocket error'));
    ws.onclose = () => {
      if (!settled) finish(new Error('Browser MCP WebSocket closed before response'));
    };
  });
}

export interface OwnBrowserProber {
  probe(opts?: { readonly force?: boolean }): Promise<OwnBrowserStatus>;
  getLastStatus(): OwnBrowserStatus | undefined;
  execute(
    commands: string,
    opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<
    { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string }
  >;
}

export function createOwnBrowserProber(deps: OwnBrowserProbeDeps = {}): OwnBrowserProber {
  const now = deps.now ?? Date.now;
  let lastFingerprint: string | null = null;
  let lastStatus: OwnBrowserStatus | undefined;

  const probe = async (opts?: { readonly force?: boolean }): Promise<OwnBrowserStatus> => {
    const passive = await runPassiveOwnBrowserCheck(deps);
    const checkedAt = now();
    if (passive.info === null) {
      const status: OwnBrowserStatus = { state: 'not_installed', checkedAt };
      lastFingerprint = passive.fingerprint;
      lastStatus = status;
      return status;
    }
    if (!passive.daemonReachable) {
      const status: OwnBrowserStatus = { state: 'disconnected', checkedAt };
      lastFingerprint = passive.fingerprint;
      lastStatus = status;
      return status;
    }
    if (
      opts?.force !== true &&
      lastFingerprint === passive.fingerprint &&
      lastStatus !== undefined
    ) {
      return lastStatus;
    }
    try {
      const rpc = await callDaemonRpc(passive.info, 'browser list', WS_PROBE_TIMEOUT_MS, deps);
      const safeText = redactOwnBrowserToken(rpc.text, passive.info.token);
      const status = parseBrowserListStatus(safeText, checkedAt);
      lastFingerprint = passive.fingerprint;
      lastStatus = status;
      return status;
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const fallbackState =
        passive.logHint === 'disconnected'
          ? 'disconnected'
          : passive.logHint === 'pairing'
            ? 'pairing'
            : 'unknown';
      const status: OwnBrowserStatus = {
        state: fallbackState,
        detail: redactOwnBrowserToken(rawMsg, passive.info.token).slice(0, 240),
        checkedAt,
      };
      lastFingerprint = passive.fingerprint;
      lastStatus = status;
      return status;
    }
  };

  const execute = async (
    commands: string,
    opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<
    { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string }
  > => {
    const trimmed = commands.trim();
    if (trimmed.length === 0) return { ok: false, message: 'commands must be a non-empty string' };
    if (trimmed.length > OWN_BROWSER_COMMANDS_MAX_CHARS) {
      return {
        ok: false,
        message: `commands exceeds ${OWN_BROWSER_COMMANDS_MAX_CHARS} character limit`,
      };
    }
    const passive = await runPassiveOwnBrowserCheck(deps);
    if (passive.info === null || !passive.daemonReachable) {
      return { ok: true, text: formatOwnBrowserSetup({ state: 'not-connected' }) };
    }
    try {
      const rpc = await callDaemonRpc(
        passive.info,
        trimmed,
        opts?.timeoutMs ?? WS_CALL_TIMEOUT_MS,
        deps,
        opts?.signal,
      );
      const safeText = redactOwnBrowserToken(rpc.text, passive.info.token);
      const guidance = classifyOwnBrowserSetupGuidance(safeText);
      if (guidance !== null) return { ok: true, text: guidance };
      if (rpc.isError)
        return { ok: false, message: safeText || 'user_computer_browser command failed' };
      return { ok: true, text: safeText };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const safe = redactOwnBrowserToken(raw, passive.info.token);
      const guidance = classifyOwnBrowserSetupGuidance(safe);
      if (guidance !== null) return { ok: true, text: guidance };
      return { ok: false, message: safe || 'user_computer_browser failed' };
    }
  };

  return { probe, getLastStatus: () => lastStatus, execute };
}
