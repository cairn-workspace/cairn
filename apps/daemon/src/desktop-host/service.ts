import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import type { DiscoveredLanHost } from '@cairn/shared';
import {
  type AwakeController,
  type AwakeMode,
  type AwakeStateSnapshot,
  createAwakeController,
  createFetchPresenceTransport,
  createMdnsDiscoveryCache,
  createPresenceReporter,
  loadOrCreateDesktopClientId,
  parseAwakeMode,
} from '@cairn/shared/client-host';
import {
  createAtomicFileTokenStore,
  createHostSwitchController,
  type DeviceTokenStore,
  type HostSwitchController,
  loadHostFile,
  type RemoteProbeOutcome,
} from '@cairn/shared/client-host/host-switch';
import {
  type HostStatus,
  type HostSwitchProgressEvent,
  LOCAL_HOST_ID,
} from '@cairn/shared/client-host/host-switch-schema';
import {
  buildNotificationDeliveryFailedPath,
  createNotificationDeliveryFailedDispatcher,
} from '@cairn/shared/client-host/notifications';
import {
  type BootErrorPayload,
  createNodeSidecarAdapters,
  createSidecarLifecycleManager,
  type SidecarAdapters,
  type SidecarLifecycleManager,
} from '@cairn/shared/client-host/sidecar';
import {
  createTrayController,
  deriveTrayRunnerStateFromSidecar,
} from '@cairn/shared/client-host/tray';
import {
  createMacosUnlockAdapter,
  type KeychainRunner,
  type MacosUnlockAdapter,
} from '@cairn/shared/client-host/unlock';
import {
  createNshUpdaterClient,
  type NshStageUpdateResult,
  type NshUpdateCheckResult,
  type NshUpdaterChannelConfig,
  type NshUpdaterClient,
  type NshUpdaterState,
  resolveNshUpdaterPlatform,
} from '@cairn/shared/client-host/updater-client';
import type {
  NshUpdaterChannel,
  NshUpdaterPlatform,
} from '@cairn/shared/client-host/updater-manifest';
import { type DesktopHostPaths, resolveDesktopHostPaths } from './paths.js';

export interface DesktopHostServiceOptions {
  readonly paths?: DesktopHostPaths;
  readonly platform?: NodeJS.Platform;
  readonly token?: string;
  readonly autoBoot?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly adapters?: SidecarAdapters;
  readonly tokenStore?: DeviceTokenStore;
  readonly awakeController?: AwakeController;
  readonly macosUnlock?: MacosUnlockAdapter;
  readonly keychainRunner?: KeychainRunner;
  readonly discoverLan?: (timeoutMs?: number) => Promise<readonly DiscoveredLanHost[]>;
  readonly updaterClient?: NshUpdaterClient;
  readonly appVersion?: string;
  readonly updaterChannel?: NshUpdaterChannel;
  readonly updaterPlatform?: NshUpdaterPlatform;
  readonly updaterBaseUrl?: string;
  readonly updaterPublicKeyPem?: string;
}

export interface DesktopHostController {
  readonly paths: DesktopHostPaths;
  readonly clientId: string;
  bootState(): {
    activeId: string;
    origin: string | null;
    serverRunning: boolean;
    runnerRunning: boolean;
    externalRunnerPid: number | null;
    runnerStarting: boolean;
    runnerDisabledByUser: boolean;
    lastBootError: BootErrorPayload | null;
  };
  hostStatus(): HostStatus;
  currentTransition(): HostSwitchProgressEvent | null;
  trayState(): {
    runner: string;
    keepAwake: string;
    lidClosedAvailable: boolean;
    activeHostId: string;
    activeOrigin: string | null;
  };
  awakeStatus(): AwakeStateSnapshot & { keepAwake: string };
  setAwake(input: { mode?: string; enabled?: boolean }): AwakeStateSnapshot & { keepAwake: string };
  presenceSnapshot(): {
    clientId: string;
    mainWindowOpen: boolean;
    windowFocused: boolean;
    canNotify: boolean;
    sleeping: boolean;
    locked: boolean;
    systemIdleSec: number;
  };
  updatePresenceWindow(patch: {
    mainWindowOpen?: boolean;
    windowFocused?: boolean;
    canNotify?: boolean;
    sleeping?: boolean;
    locked?: boolean;
  }): ReturnType<DesktopHostController['presenceSnapshot']>;
  pushPresence(input: {
    origin?: string;
    teamId: string;
    token?: string;
  }): Promise<{ ok: boolean; status: number }>;
  bootActive(): Promise<ReturnType<DesktopHostController['bootState']>>;
  addRemote(url: string, label?: string): Promise<HostStatus>;
  removeRemote(id: string): Promise<HostStatus>;
  switchHost(id: string, pressedAtMs?: number): Promise<HostStatus>;
  setRunnerEnabled(enabled?: boolean): Promise<{
    enabled: boolean;
    tray: ReturnType<DesktopHostController['trayState']>;
  }>;
  getDeviceToken(origin: string, environmentId?: string | null): Promise<string | null>;
  saveDeviceToken(origin: string, token: string, environmentId?: string | null): Promise<void>;
  clearDeviceToken(origin: string, environmentId?: string | null): Promise<void>;
  discoverLan(timeoutMs?: number): Promise<readonly DiscoveredLanHost[]>;
  macosUnlock(): MacosUnlockAdapter;
  updaterChannel(): NshUpdaterChannelConfig;
  updaterState(): NshUpdaterState;
  checkForUpdate(opts?: { allowDowngrade?: boolean }): Promise<NshUpdateCheckResult>;
  stageUpdate(opts: {
    manifest: unknown;
    artifactBytes: Uint8Array;
    publicKeyPem?: string;
    allowDowngrade?: boolean;
  }): NshStageUpdateResult;
  recordUpdateBootAttempt(): { readonly rolledBack: boolean; readonly state: NshUpdaterState };
  confirmUpdateTrialBoot(): NshUpdaterState;
  rollbackUpdate(reason?: string): NshUpdaterState;
  reportNotificationDeliveryFailed(input: {
    origin?: string;
    teamId: string;
    entityId: string;
    deliveryId: string;
    token?: string;
  }): Promise<{ ok: boolean; status: number }>;
  subscribe(listener: (event: string, data: unknown) => void): () => void;
  close(): Promise<void>;
}

export interface DesktopHostServerHandle {
  readonly controller: DesktopHostController;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > 1_048_576) throw new Error('Request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function bearerMatches(header: string | undefined, expectedToken: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function writeRuntimeFile(
  filePath: string,
  payload: { url: string; port: number; token: string },
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o600);
  }
}

function mapRequestedAwakeMode(input: { mode?: string; enabled?: boolean }): AwakeMode {
  if (typeof input.mode === 'string') {
    const parsed = parseAwakeMode(input.mode);
    if (parsed !== null) return parsed;
    if (input.mode === 'system') return 'off';
    if (input.mode === 'screen-on' || input.mode === 'lid-closed') return 'always';
    throw new Error(`Unsupported keep-awake mode '${input.mode}'.`);
  }
  if (input.enabled === undefined) return 'always';
  return input.enabled ? 'always' : 'off';
}

function awakeModeToTrayLabel(mode: AwakeMode): string {
  if (mode === 'off') return 'system';
  return mode === 'always' ? 'screen-on' : 'when_runner_active';
}

async function probeRemote(origin: string, fetchImpl: typeof fetch): Promise<RemoteProbeOutcome> {
  const base = stripTrailingSlashes(origin);
  try {
    const versionRes = await fetchImpl(`${base}/api/server/version`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!versionRes.ok) {
      return { ok: false, kind: 'http_error', status: versionRes.status };
    }
    try {
      const descRes = await fetchImpl(`${base}/api/remote/descriptor`, {
        signal: AbortSignal.timeout(2_500),
      });
      if (descRes.ok) {
        const desc = (await descRes.json()) as { environmentId?: unknown };
        if (typeof desc.environmentId === 'string' && desc.environmentId.length > 0) {
          return { ok: true, environmentId: desc.environmentId };
        }
      }
    } catch {}
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      kind: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createDesktopHostController(
  options: DesktopHostServiceOptions = {},
): DesktopHostController {
  const paths = options.paths ?? resolveDesktopHostPaths();
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetchImpl ?? fetch;
  const adapters = options.adapters ?? createNodeSidecarAdapters();
  const tokenStore = options.tokenStore ?? createAtomicFileTokenStore(paths.tokenFile);
  const clientId = loadOrCreateDesktopClientId(paths.clientIdFile, platform);
  const awake = options.awakeController ?? createAwakeController({ platform });
  const mdns = createMdnsDiscoveryCache({ platform });
  const unlock =
    options.macosUnlock ??
    createMacosUnlockAdapter({
      platform,
      ...(options.keychainRunner !== undefined ? { runner: options.keychainRunner } : {}),
    });
  const notifications = createNotificationDeliveryFailedDispatcher();
  const updater =
    options.updaterClient ??
    createNshUpdaterClient({
      stateFile: paths.updaterStateFile,
      updatesDir: paths.updatesDir,
      currentVersion: options.appVersion ?? process.env.CAIRN_NSH_APP_VERSION ?? '0.1.0',
      channel: options.updaterChannel ?? 'preview',
      platform: options.updaterPlatform ?? resolveNshUpdaterPlatform(platform),
      ...(options.updaterBaseUrl !== undefined ? { baseUrl: options.updaterBaseUrl } : {}),
      ...(options.updaterPublicKeyPem !== undefined
        ? { publicKeyPem: options.updaterPublicKeyPem }
        : {}),
      fetchImpl,
    });
  const listeners = new Set<(event: string, data: unknown) => void>();

  const emit = (event: string, data: unknown) => {
    for (const listener of listeners) listener(event, data);
  };

  let remoteOrigin: string | null = null;
  let presenceState = {
    clientId,
    mainWindowOpen: true,
    windowFocused: true,
    canNotify: true,
    sleeping: false,
    locked: false,
    systemIdleSec: 0,
  };

  const sidecar: SidecarLifecycleManager = createSidecarLifecycleManager({
    resourcesRoot: paths.appDataDir,
    homeDir: paths.appDataDir,
    platform,
    serverEntry: paths.serverEntry,
    runnerEntry: paths.runnerEntry,
    ...(paths.webDir !== undefined ? { webDir: paths.webDir } : {}),
    adapters,
  });

  const tray = createTrayController({
    sidecar,
    lidClosedAvailable: platform === 'darwin',
  });

  const hostSwitch: HostSwitchController = createHostSwitchController({
    hostFilePath: paths.hostFile,
    tokenStore,
    probeRemote: (origin) => probeRemote(origin, fetchImpl),
    stopCurrentHost: async () => {
      remoteOrigin = null;
      await sidecar.shutdownAll();
    },
    startLocalHost: async () => {
      remoteOrigin = null;
      const origin = await sidecar.startLocal();
      return { origin };
    },
    openHost: async (target) => {
      if (target.kind === 'local') {
        const origin = sidecar.getState().origin;
        if (origin !== null) {
          void sidecar.startLocalRunner(origin);
        }
      } else {
        remoteOrigin = target.origin;
      }
    },
    onProgress: (event) => emit('transition', event),
  });

  const bootState = () => {
    const file = loadHostFile(paths.hostFile);
    const snap = sidecar.getState();
    return {
      activeId: file.hosts.activeId,
      origin: snap.origin ?? remoteOrigin,
      serverRunning: snap.serverPid !== null,
      runnerRunning: snap.runnerPid !== null,
      externalRunnerPid: snap.externalRunnerPid,
      runnerStarting: snap.runnerStarting,
      runnerDisabledByUser: snap.runnerDisabledByUser,
      lastBootError: snap.lastBootError,
    };
  };

  const trayState = () => {
    const file = loadHostFile(paths.hostFile);
    const isLocal = file.hosts.activeId === LOCAL_HOST_ID;
    const snap = sidecar.getState();
    return {
      runner: deriveTrayRunnerStateFromSidecar(snap, isLocal),
      keepAwake: awakeModeToTrayLabel(awake.getState().mode),
      lidClosedAvailable: platform === 'darwin',
      activeHostId: file.hosts.activeId,
      activeOrigin: snap.origin ?? remoteOrigin,
    };
  };

  const unsubscribeSidecar = sidecar.subscribe(() => {
    const snap = sidecar.getState();
    awake.setRunnerActive(snap.runnerPid !== null);
    emit('boot', bootState());
    emit('tray', trayState());
  });

  const bootActive = async () => {
    const file = loadHostFile(paths.hostFile);
    const activeId = file.hosts.activeId;
    if (activeId === LOCAL_HOST_ID) {
      remoteOrigin = null;
      const origin = await sidecar.startLocal();
      void sidecar.startLocalRunner(origin);
    } else {
      const remote = file.hosts.remotes.find((r) => r.id === activeId);
      remoteOrigin = remote ? stripTrailingSlashes(remote.url) : null;
    }
    return bootState();
  };

  const resolveOrigin = (explicit?: string): string | null => {
    if (typeof explicit === 'string' && explicit.trim().length > 0) {
      return stripTrailingSlashes(explicit.trim());
    }
    return sidecar.getState().origin ?? remoteOrigin;
  };

  return {
    paths,
    clientId,
    bootState,
    hostStatus: () => hostSwitch.getStatus(),
    currentTransition: () => hostSwitch.getCurrentTransition(),
    trayState,
    awakeStatus: () => {
      const snap = awake.getState();
      return { ...snap, keepAwake: awakeModeToTrayLabel(snap.mode) };
    },
    setAwake: (input) => {
      const mode = mapRequestedAwakeMode(input);
      awake.setMode(mode);
      const snap = awake.getState();
      emit('tray', trayState());
      return { ...snap, keepAwake: awakeModeToTrayLabel(snap.mode) };
    },
    presenceSnapshot: () => ({ ...presenceState }),
    updatePresenceWindow: (patch) => {
      presenceState = {
        ...presenceState,
        ...(patch.mainWindowOpen !== undefined ? { mainWindowOpen: patch.mainWindowOpen } : {}),
        ...(patch.windowFocused !== undefined ? { windowFocused: patch.windowFocused } : {}),
        ...(patch.canNotify !== undefined ? { canNotify: patch.canNotify } : {}),
        ...(patch.sleeping !== undefined ? { sleeping: patch.sleeping } : {}),
        ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
      };
      return { ...presenceState };
    },
    pushPresence: async (input) => {
      const origin = resolveOrigin(input.origin);
      if (origin === null) return { ok: true, status: 204 };
      const storedToken = input.token ?? (await tokenStore.getToken({ origin }));
      const reporter = createPresenceReporter({
        clientId,
        teamId: input.teamId,
        throttleMs: 0,
        transport: createFetchPresenceTransport({
          baseUrl: origin,
          fetchImpl,
          getAuthHeaders: (): Record<string, string> =>
            storedToken ? { authorization: `Bearer ${storedToken}` } : {},
        }),
      });
      try {
        await reporter.report({
          mainWindowOpen: presenceState.mainWindowOpen,
          focused: presenceState.windowFocused,
          activeThreadId: null,
          locked: presenceState.locked,
          sleeping: presenceState.sleeping,
          systemIdleSec: presenceState.systemIdleSec,
          canNotify: presenceState.canNotify,
        });
        return { ok: true, status: 200 };
      } catch {
        return { ok: false, status: 502 };
      } finally {
        reporter.dispose();
      }
    },
    bootActive,
    addRemote: async (url, label) => {
      const res = await hostSwitch.addRemote({ url, ...(label ? { label } : {}) });
      if (!res.ok) throw new Error(`Invalid remote address: ${res.reason}`);
      return res.status;
    },
    removeRemote: async (id) => {
      const res = await hostSwitch.removeRemote(id);
      if (!res.ok) throw new Error(res.error);
      if (res.wasActive) await bootActive();
      return res.status;
    },
    switchHost: async (id, pressedAtMs) => {
      const res = await hostSwitch.switchTo(
        id,
        pressedAtMs !== undefined ? { pressedAtMs } : undefined,
      );
      if (!res.ok) throw new Error(`Host switch failed: ${res.reason.kind}`);
      return res.status;
    },
    setRunnerEnabled: async (enabled) => {
      const active = await sidecar.setRunnerEnabled(enabled);
      return { enabled: active, tray: trayState() };
    },
    getDeviceToken: async (origin, environmentId) =>
      tokenStore.getToken({
        origin,
        ...(environmentId ? { environmentId } : {}),
      }),
    saveDeviceToken: async (origin, token, environmentId) =>
      tokenStore.setToken({
        origin,
        token,
        ...(environmentId ? { environmentId } : {}),
      }),
    clearDeviceToken: async (origin, environmentId) => {
      await tokenStore.clearToken({
        origin,
        ...(environmentId ? { environmentId } : {}),
      });
    },
    discoverLan: async (timeoutMs) =>
      options.discoverLan ? options.discoverLan(timeoutMs) : mdns.discover(timeoutMs),
    macosUnlock: () => unlock,
    updaterChannel: () => updater.getChannelConfig(),
    updaterState: () => updater.getState(),
    checkForUpdate: (opts) => updater.checkForUpdate(opts),
    stageUpdate: (opts) => updater.stageUpdate(opts),
    recordUpdateBootAttempt: () => updater.recordBootAttempt(),
    confirmUpdateTrialBoot: () => updater.confirmTrialBoot(),
    rollbackUpdate: (reason) => updater.rollbackUpdate(reason),
    reportNotificationDeliveryFailed: async (input) => {
      notifications.emit(input.deliveryId);
      const origin = resolveOrigin(input.origin);
      if (origin === null) return { ok: true, status: 204 };
      const storedToken = input.token ?? (await tokenStore.getToken({ origin }));
      const path = buildNotificationDeliveryFailedPath(input.teamId, input.entityId);
      const res = await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(storedToken ? { authorization: `Bearer ${storedToken}` } : {}),
        },
        body: JSON.stringify({ deliveryId: input.deliveryId }),
      });
      return { ok: res.ok, status: res.status };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: async () => {
      unsubscribeSidecar();
      tray.dispose();
      notifications.clear();
      awake.dispose();
      await sidecar.shutdownAll();
    },
  };
}

export async function startDesktopHostServer(
  options: DesktopHostServiceOptions = {},
): Promise<DesktopHostServerHandle> {
  const controller = createDesktopHostController(options);
  const token = options.token ?? randomBytes(32).toString('base64url');
  const sseClients = new Set<ServerResponse>();
  const unsubscribe = controller.subscribe((event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {}
    }
  });

  const server = createServer(async (req, res) => {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader !== '') {
      sendJson(res, 403, { error: 'browser origins are forbidden on desktop-host control API' });
      return;
    }
    if (!bearerMatches(req.headers.authorization, token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (method === 'GET' && path === '/host/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: tray\ndata: ${JSON.stringify(controller.trayState())}\n\n`);
        res.write(`event: boot\ndata: ${JSON.stringify(controller.bootState())}\n\n`);
        sseClients.add(res);
        req.once('close', () => sseClients.delete(res));
        return;
      }
      if (method === 'GET' && path === '/host/boot') {
        sendJson(res, 200, controller.bootState());
        return;
      }
      if (method === 'POST' && path === '/host/boot/retry') {
        sendJson(res, 200, await controller.bootActive());
        return;
      }
      if (method === 'GET' && path === '/host/status') {
        sendJson(res, 200, controller.hostStatus());
        return;
      }
      if (method === 'GET' && path === '/host/transition') {
        sendJson(res, 200, { transition: controller.currentTransition() });
        return;
      }
      if (method === 'POST' && path === '/host/remotes') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.addRemote(
            String(body.url ?? ''),
            typeof body.label === 'string' ? body.label : undefined,
          ),
        );
        return;
      }
      if (method === 'DELETE' && path.startsWith('/host/remotes/')) {
        const id = decodeURIComponent(path.slice('/host/remotes/'.length));
        sendJson(res, 200, await controller.removeRemote(id));
        return;
      }
      if (method === 'POST' && path === '/host/switch') {
        const body = await readJsonBody(req);
        const pressedAtMs =
          typeof body.pressedAtMs === 'number' && Number.isFinite(body.pressedAtMs)
            ? body.pressedAtMs
            : undefined;
        sendJson(res, 200, await controller.switchHost(String(body.id ?? ''), pressedAtMs));
        return;
      }
      if (method === 'POST' && path === '/host/device-tokens/get') {
        const body = await readJsonBody(req);
        const value = await controller.getDeviceToken(
          String(body.origin ?? ''),
          typeof body.environmentId === 'string' ? body.environmentId : null,
        );
        sendJson(res, 200, { token: value });
        return;
      }
      if (method === 'POST' && path === '/host/device-tokens/save') {
        const body = await readJsonBody(req);
        await controller.saveDeviceToken(
          String(body.origin ?? ''),
          String(body.token ?? ''),
          typeof body.environmentId === 'string' ? body.environmentId : null,
        );
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && path === '/host/device-tokens/clear') {
        const body = await readJsonBody(req);
        await controller.clearDeviceToken(
          String(body.origin ?? ''),
          typeof body.environmentId === 'string' ? body.environmentId : null,
        );
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && path === '/host/discover-lan') {
        const rawTimeout = parsedUrl.searchParams.get('timeoutMs');
        const timeoutMs = rawTimeout ? Number.parseInt(rawTimeout, 10) : undefined;
        const hosts = await controller.discoverLan(
          Number.isFinite(timeoutMs) ? timeoutMs : undefined,
        );
        sendJson(res, 200, { hosts });
        return;
      }
      if (method === 'GET' && path === '/host/awake') {
        sendJson(res, 200, controller.awakeStatus());
        return;
      }
      if (method === 'POST' && path === '/host/awake') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          controller.setAwake({
            ...(typeof body.mode === 'string' ? { mode: body.mode } : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          }),
        );
        return;
      }
      if (method === 'GET' && path === '/host/macos-unlock') {
        sendJson(res, 200, await controller.macosUnlock().status());
        return;
      }
      if (method === 'POST' && path === '/host/macos-unlock') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.macosUnlock().save({
            ...(typeof body.username === 'string' ? { username: body.username } : {}),
            password: String(body.password ?? ''),
          }),
        );
        return;
      }
      if (method === 'DELETE' && path === '/host/macos-unlock') {
        sendJson(res, 200, await controller.macosUnlock().clear());
        return;
      }
      if (method === 'GET' && path === '/host/presence') {
        sendJson(res, 200, controller.presenceSnapshot());
        return;
      }
      if (method === 'POST' && path === '/host/presence/window') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          controller.updatePresenceWindow({
            ...(typeof body.mainWindowOpen === 'boolean'
              ? { mainWindowOpen: body.mainWindowOpen }
              : {}),
            ...(typeof body.windowFocused === 'boolean'
              ? { windowFocused: body.windowFocused }
              : {}),
            ...(typeof body.canNotify === 'boolean' ? { canNotify: body.canNotify } : {}),
            ...(typeof body.sleeping === 'boolean' ? { sleeping: body.sleeping } : {}),
            ...(typeof body.locked === 'boolean' ? { locked: body.locked } : {}),
          }),
        );
        return;
      }
      if (method === 'POST' && path === '/host/presence/push') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.pushPresence({
            teamId: String(body.teamId ?? ''),
            ...(typeof body.origin === 'string' ? { origin: body.origin } : {}),
            ...(typeof body.token === 'string' ? { token: body.token } : {}),
          }),
        );
        return;
      }
      if (method === 'GET' && path === '/host/tray') {
        sendJson(res, 200, controller.trayState());
        return;
      }
      if (method === 'POST' && path === '/host/runner') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.setRunnerEnabled(
            typeof body.enabled === 'boolean' ? body.enabled : undefined,
          ),
        );
        return;
      }
      if (method === 'GET' && path === '/host/update-channel') {
        sendJson(res, 200, {
          ...controller.updaterChannel(),
          state: controller.updaterState(),
        });
        return;
      }
      if (method === 'POST' && path === '/host/update/check') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.checkForUpdate({
            allowDowngrade: body.allowDowngrade === true,
          }),
        );
        return;
      }
      if (method === 'POST' && path === '/host/update/stage') {
        const body = await readJsonBody(req);
        let artifactBytes: Uint8Array;
        if (typeof body.artifactBase64 === 'string') {
          artifactBytes = Buffer.from(body.artifactBase64, 'base64');
        } else if (typeof body.artifactUrl === 'string' && body.artifactUrl.trim().length > 0) {
          const download = await (options.fetchImpl ?? fetch)(body.artifactUrl.trim());
          if (!download.ok) {
            sendJson(res, 502, { ok: false, reason: 'download-failed', status: download.status });
            return;
          }
          artifactBytes = new Uint8Array(await download.arrayBuffer());
        } else {
          sendJson(res, 400, { ok: false, reason: 'missing-artifact' });
          return;
        }
        const staged = controller.stageUpdate({
          manifest: body.manifest,
          artifactBytes,
          ...(typeof body.publicKeyPem === 'string' ? { publicKeyPem: body.publicKeyPem } : {}),
          allowDowngrade: body.allowDowngrade === true,
        });
        sendJson(res, staged.ok ? 200 : 400, staged);
        return;
      }
      if (method === 'POST' && path === '/host/update/boot-attempt') {
        sendJson(res, 200, controller.recordUpdateBootAttempt());
        return;
      }
      if (method === 'POST' && path === '/host/update/confirm') {
        sendJson(res, 200, controller.confirmUpdateTrialBoot());
        return;
      }
      if (method === 'POST' && path === '/host/update/rollback') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          controller.rollbackUpdate(typeof body.reason === 'string' ? body.reason : undefined),
        );
        return;
      }
      if (method === 'POST' && path === '/host/notifications/delivery-failed') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await controller.reportNotificationDeliveryFailed({
            teamId: String(body.teamId ?? ''),
            entityId: String(body.entityId ?? ''),
            deliveryId: String(body.deliveryId ?? ''),
            ...(typeof body.origin === 'string' ? { origin: body.origin } : {}),
            ...(typeof body.token === 'string' ? { token: body.token } : {}),
          }),
        );
        return;
      }
      sendJson(res, 404, { error: `Unknown route ${method} ${path}` });
    } catch (error) {
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const port = address.port;
  const url = `http://127.0.0.1:${port}`;
  writeRuntimeFile(controller.paths.runtimeFile, { url, port, token });

  if (options.autoBoot !== false) {
    try {
      await controller.bootActive();
    } catch {}
  }

  return {
    controller,
    port,
    url,
    token,
    close: async () => {
      unsubscribe();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {}
      }
      sseClients.clear();
      await controller.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
