import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type DiscoveredLanHost, stripTrailingSlashes } from '@cairn/shared';
import { browseLanCairnHosts } from '../../inventory/mdns-discovery.js';
import { DAEMON_VERSION } from '../version.js';
import {
  createDesktopHostLifecycle,
  type DesktopHostLifecycle,
  fetchLocalServerInFlight,
  type ParentWatcherFactory,
} from './lifecycle.js';
import {
  removeRuntimeFile,
  resolveDesktopHostMachineId,
  writeRuntimeFile,
} from './runner-machine-id.js';

const DESKTOP_HOST_HEALTH_TIMEOUT_MS = 4_000;
const DESKTOP_HOST_PROBE_TIMEOUT_MS = 2_500;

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
import type { RunnerCapabilitySnapshot } from '@cairn/shared/client-host/runner-capabilities';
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
import { timingSafeTokenEqual } from '@cairn/shared/timing-safe';
import { createRunnerCapabilityRegistry } from '../../inventory/capabilities/toggles.js';
import { type DesktopHostPaths, resolveDesktopHostPaths } from './paths.js';

const PREVIOUS_APP_EXIT_MS = 8_000;

export interface DesktopHostServiceOptions {
  readonly paths?: DesktopHostPaths;
  readonly platform?: NodeJS.Platform;
  readonly token?: string;
  readonly autoBoot?: boolean;
  readonly localOnly?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly adapters?: SidecarAdapters;
  readonly tokenStore?: DeviceTokenStore;
  readonly awakeController?: AwakeController;
  readonly macosUnlock?: MacosUnlockAdapter;
  readonly keychainRunner?: KeychainRunner;
  readonly discoverLan?: (
    timeoutMs?: number,
    options?: { refresh?: boolean; excludeInstanceIds?: Iterable<string> },
  ) => Promise<readonly DiscoveredLanHost[]>;
  readonly bonjourBrowse?: (timeoutMs: number) => Promise<readonly DiscoveredLanHost[]>;
  readonly parentPid?: number | null;
  readonly runtimeVersion?: string;
  readonly entryPath?: string;
  readonly drainPollMs?: number;
  readonly watchParent?: ParentWatcherFactory;
  readonly readLocalServerInFlight?: () => Promise<number>;
  readonly readRunnerInFlight?: () => number;
  readonly onLifecycleShutdown?: () => void | Promise<void>;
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
  localAuthToken(): string | null;
  hostStatus(): HostStatus;
  currentTransition(): HostSwitchProgressEvent | null;
  trayState(): {
    runner: string;
    keepAwake: string;
    lidClosedAvailable: boolean;
    activeHostId: string;
    activeOrigin: string | null;
    machineId: string | null;
  };
  capabilities(): RunnerCapabilitySnapshot;
  setCapabilities(patch: unknown): RunnerCapabilitySnapshot;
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
    systemIdleSec?: number;
  }): ReturnType<DesktopHostController['presenceSnapshot']>;
  pushPresence(input: {
    origin?: string;
    teamId: string;
    token?: string;
    activeThreadId?: string | null;
  }): Promise<{ ok: boolean; status: number }>;
  bootActive(): Promise<ReturnType<DesktopHostController['bootState']>>;
  runForRemote(
    origin: string,
    authToken: string,
  ): Promise<ReturnType<DesktopHostController['bootState']>>;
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
  discoverLan(
    timeoutMs?: number,
    options?: { refresh?: boolean; excludeInstanceIds?: Iterable<string> },
  ): Promise<readonly DiscoveredLanHost[]>;
  macosUnlock(): MacosUnlockAdapter;
  reportNotificationDeliveryFailed(input: {
    origin?: string;
    teamId: string;
    entityId: string;
    deliveryId: string;
    token?: string;
  }): Promise<{ ok: boolean; status: number }>;
  subscribe(listener: (event: string, data: unknown) => void): () => void;
  runnerInFlightCount(): number;
  localDrainTarget(): Promise<{ origin: string; token: string | null } | null>;
  close(): Promise<void>;
}

export interface DesktopHostServerHandle {
  readonly controller: DesktopHostController;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly lifecycle: DesktopHostLifecycle;
  close(): Promise<void>;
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
  return timingSafeTokenEqual(header.slice('Bearer '.length).trim(), expectedToken);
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
      signal: AbortSignal.timeout(DESKTOP_HOST_HEALTH_TIMEOUT_MS),
    });
    if (!versionRes.ok) {
      return { ok: false, kind: 'http_error', status: versionRes.status };
    }
    try {
      const descRes = await fetchImpl(`${base}/api/remote/descriptor`, {
        signal: AbortSignal.timeout(DESKTOP_HOST_PROBE_TIMEOUT_MS),
      });
      if (descRes.ok) {
        const desc = (await descRes.json()) as { environmentId?: unknown };
        if (typeof desc.environmentId === 'string' && desc.environmentId.length > 0) {
          return { ok: true, environmentId: desc.environmentId };
        }
      }
    } catch (err) {
      console.warn('[desktop-host] failed to fetch optional remote descriptor', {
        base,
        err: err instanceof Error ? err.message : String(err),
      });
    }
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
  const mdns = createMdnsDiscoveryCache({
    platform,
    bonjourBrowse: options.bonjourBrowse ?? ((timeoutMs) => browseLanCairnHosts({ timeoutMs })),
  });
  const unlock =
    options.macosUnlock ??
    createMacosUnlockAdapter({
      platform,
      ...(options.keychainRunner !== undefined ? { runner: options.keychainRunner } : {}),
    });
  const notifications = createNotificationDeliveryFailedDispatcher();
  const capabilities = createRunnerCapabilityRegistry({
    home: paths.appDataDir,
    onChange: (snap) => emit('capabilities', snap),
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
    ...(options.localOnly ? { soleOwnerWaitMs: PREVIOUS_APP_EXIT_MS } : {}),
    adapters,
  });

  const activeHostId = () =>
    options.localOnly ? LOCAL_HOST_ID : loadHostFile(paths.hostFile).hosts.activeId;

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
    const snap = sidecar.getState();
    return {
      activeId: activeHostId(),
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
    const activeId = activeHostId();
    const isLocal = activeId === LOCAL_HOST_ID;
    const snap = sidecar.getState();
    return {
      runner: deriveTrayRunnerStateFromSidecar(snap, isLocal),
      keepAwake: awakeModeToTrayLabel(awake.getState().mode),
      lidClosedAvailable: platform === 'darwin',
      activeHostId: activeId,
      activeOrigin: snap.origin ?? remoteOrigin,
      machineId: resolveDesktopHostMachineId(snap.origin, snap.serverPid, paths.appDataDir),
    };
  };

  const unsubscribeSidecar = sidecar.subscribe(() => {
    const snap = sidecar.getState();
    awake.setRunnerActive(snap.runnerPid !== null);
    emit('boot', bootState());
    emit('tray', trayState());
  });

  const bootActive = async () => {
    const activeId = activeHostId();
    if (activeId === LOCAL_HOST_ID) {
      remoteOrigin = null;
      const origin = await sidecar.startLocal();
      void sidecar.startLocalRunner(origin);
    } else {
      const remote = loadHostFile(paths.hostFile).hosts.remotes.find((r) => r.id === activeId);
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

  const localTokenForOrigin = (origin: string): string | null =>
    sidecar.getState().origin === origin ? sidecar.getAuthToken() : null;

  return {
    paths,
    clientId,
    bootState,
    localAuthToken: () => sidecar.getAuthToken(),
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
      const keepAwake = awakeModeToTrayLabel(snap.mode);
      tray.setKeepAwakeMode(mode === 'off' ? 'system' : 'screen-on');
      const payload = { ...snap, keepAwake };
      emit('awake', payload);
      emit('tray', trayState());
      return payload;
    },
    presenceSnapshot: () => ({ ...presenceState }),
    updatePresenceWindow: (patch) => {
      const nextIdle =
        typeof patch.systemIdleSec === 'number' && Number.isFinite(patch.systemIdleSec)
          ? Math.max(0, Math.floor(patch.systemIdleSec))
          : undefined;
      presenceState = {
        ...presenceState,
        ...(patch.mainWindowOpen !== undefined ? { mainWindowOpen: patch.mainWindowOpen } : {}),
        ...(patch.windowFocused !== undefined ? { windowFocused: patch.windowFocused } : {}),
        ...(patch.canNotify !== undefined ? { canNotify: patch.canNotify } : {}),
        ...(patch.sleeping !== undefined ? { sleeping: patch.sleeping } : {}),
        ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
        ...(nextIdle !== undefined ? { systemIdleSec: nextIdle } : {}),
      };
      return { ...presenceState };
    },
    pushPresence: async (input) => {
      const origin = resolveOrigin(input.origin);
      if (origin === null) return { ok: true, status: 204 };
      const storedToken =
        input.token ?? localTokenForOrigin(origin) ?? (await tokenStore.getToken({ origin }));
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
          activeThreadId: input.activeThreadId ?? null,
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
    runForRemote: async (origin, authToken) => {
      await sidecar.startRemoteRunner({ origin, authToken });
      return bootState();
    },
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
      const active = await tray.setRunnerEnabled(enabled);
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
    discoverLan: async (timeoutMs, discoverOpts) =>
      options.discoverLan
        ? options.discoverLan(timeoutMs, discoverOpts)
        : mdns.discover(timeoutMs, discoverOpts),
    macosUnlock: () => unlock,
    reportNotificationDeliveryFailed: async (input) => {
      notifications.emit(input.deliveryId);
      const origin = resolveOrigin(input.origin);
      if (origin === null) return { ok: true, status: 204 };
      const storedToken =
        input.token ?? localTokenForOrigin(origin) ?? (await tokenStore.getToken({ origin }));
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
    capabilities: () => capabilities.snapshot(),
    setCapabilities: (patch) => capabilities.setToggles(patch),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    runnerInFlightCount: () => sidecar.runnerInFlightCount(),
    localDrainTarget: async () => {
      const snap = sidecar.getState();
      if (snap.serverPid === null || snap.origin === null) return null;
      const token =
        sidecar.getAuthToken() ??
        (await tokenStore.getToken({ origin: snap.origin }).catch(() => null));
      return { origin: snap.origin, token };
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const runtimeVersion = options.runtimeVersion ?? DAEMON_VERSION;
  const entryPath = options.entryPath ?? process.argv[1] ?? '';
  let closeHandle: (() => Promise<void>) | null = null;
  const sseClients = new Set<ServerResponse>();
  const broadcastSse = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch (err) {
        console.warn('[desktop-host] failed to write SSE event frame', {
          event,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
  const lifecycle = createDesktopHostLifecycle({
    appDataDir: controller.paths.appDataDir,
    runtimeVersion,
    entryPath,
    ...(options.parentPid !== undefined ? { initialParentPid: options.parentPid } : {}),
    ...(options.drainPollMs !== undefined ? { drainPollMs: options.drainPollMs } : {}),
    ...(options.watchParent ? { watchParent: options.watchParent } : {}),
    readLocalServerInFlight:
      options.readLocalServerInFlight ??
      (async () => {
        const target = await controller.localDrainTarget();
        return target
          ? fetchLocalServerInFlight({ origin: target.origin, token: target.token, fetchImpl })
          : 0;
      }),
    readRunnerInFlight: options.readRunnerInFlight ?? (() => controller.runnerInFlightCount()),
    isServerRunning: () => controller.bootState().serverRunning,
    isRunnerRunning: () => controller.bootState().runnerRunning,
    onShutdown: async () => {
      if (options.onLifecycleShutdown) {
        await options.onLifecycleShutdown();
        return;
      }
      if (closeHandle) await closeHandle();
    },
    onLifecycleChange: (event) => {
      broadcastSse('lifecycle', event);
    },
  });
  const unsubscribe = controller.subscribe((event, data) => {
    broadcastSse(event, data);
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
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, await lifecycle.health());
        return;
      }
      if (method === 'POST' && path === '/host/attach') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await lifecycle.attach({
            ...(typeof body.parentPid === 'number' ? { parentPid: body.parentPid } : {}),
            ...(typeof body.clientVersion === 'string'
              ? { clientVersion: body.clientVersion }
              : {}),
            ...(typeof body.entryPath === 'string' ? { entryPath: body.entryPath } : {}),
          }),
        );
        return;
      }
      if (method === 'POST' && path === '/host/shutdown-if-idle') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await lifecycle.shutdownIfIdle({
            ...(typeof body.markPendingIfBusy === 'boolean'
              ? { markPendingIfBusy: body.markPendingIfBusy }
              : {}),
          }),
        );
        return;
      }
      if (method === 'GET' && path === '/host/events') {
        const health = await lifecycle.health();
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: tray\ndata: ${JSON.stringify(controller.trayState())}\n\n`);
        res.write(`event: boot\ndata: ${JSON.stringify(controller.bootState())}\n\n`);
        res.write(`event: awake\ndata: ${JSON.stringify(controller.awakeStatus())}\n\n`);
        res.write(`event: capabilities\ndata: ${JSON.stringify(controller.capabilities())}\n\n`);
        res.write(
          `event: lifecycle\ndata: ${JSON.stringify({
            hostState: health.hostState,
            inFlightCount: health.inFlightCount,
            restartPendingOnIdle: health.restartPendingOnIdle,
          })}\n\n`,
        );
        sseClients.add(res);
        req.once('close', () => sseClients.delete(res));
        return;
      }
      if (path === '/host/capabilities' && (method === 'GET' || method === 'PATCH')) {
        const out =
          method === 'GET'
            ? controller.capabilities()
            : controller.setCapabilities(await readJsonBody(req));
        sendJson(res, 200, out);
        return;
      }
      if (method === 'GET' && path === '/host/boot') {
        const authToken = controller.localAuthToken();
        return sendJson(
          res,
          200,
          authToken ? { ...controller.bootState(), authToken } : controller.bootState(),
        );
      }
      if (method === 'POST' && path === '/host/boot/retry') {
        const state = await controller.bootActive();
        const authToken = controller.localAuthToken();
        return sendJson(res, 200, authToken ? { ...state, authToken } : state);
      }
      if (method === 'POST' && path === '/host/remote-runner') {
        const body = await readJsonBody(req);
        if (typeof body.origin !== 'string' || typeof body.token !== 'string') {
          sendJson(res, 400, { error: 'origin and token are required' });
          return;
        }
        sendJson(res, 200, await controller.runForRemote(body.origin, body.token));
        return;
      }
      if (method === 'GET' && path === '/host/status')
        return sendJson(res, 200, controller.hostStatus());
      if (method === 'GET' && path === '/host/transition')
        return sendJson(res, 200, { transition: controller.currentTransition() });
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
        return sendJson(res, 200, await controller.removeRemote(id));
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
        const refreshParam = parsedUrl.searchParams.get('refresh');
        const refresh = refreshParam === '1' || refreshParam === 'true';
        const excludeIds = parsedUrl.searchParams
          .getAll('excludeInstanceId')
          .map((id) => id.trim())
          .filter((id) => id !== '');
        const hosts = await controller.discoverLan(
          Number.isFinite(timeoutMs) ? timeoutMs : undefined,
          {
            refresh,
            ...(excludeIds.length > 0 ? { excludeInstanceIds: excludeIds } : {}),
          },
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
            ...(typeof body.systemIdleSec === 'number' && Number.isFinite(body.systemIdleSec)
              ? { systemIdleSec: body.systemIdleSec }
              : {}),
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
            ...(body.activeThreadId === null || typeof body.activeThreadId === 'string'
              ? { activeThreadId: body.activeThreadId }
              : {}),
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
  writeRuntimeFile(controller.paths.runtimeFile, {
    url,
    port,
    token,
    pid: process.pid,
    appDataDir: controller.paths.appDataDir,
    runtimeVersion,
    entryPath,
  });

  if (options.autoBoot !== false) {
    try {
      await controller.bootActive();
    } catch (err) {
      console.warn('[desktop-host] autoBoot failed during desktop-host startup', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    lifecycle.dispose();
    removeRuntimeFile(controller.paths.runtimeFile);
    unsubscribe();
    for (const client of sseClients) {
      try {
        client.end();
      } catch (err) {
        console.warn('[desktop-host] failed to end SSE client on shutdown', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    sseClients.clear();
    await controller.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closeHandle = close;

  return { controller, port, url, token, lifecycle, close };
}
