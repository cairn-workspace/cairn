import { appInfo, openUrl } from "nsh";
import { currentPlatformOs, isPlatformCapabilityNative } from "../lib/platform/index";
import { run } from "process";
import { connect as wsConnect } from "websocket";
import { CAIRN_HEADERS } from "../../../../packages/shared/src/protocol/headers";
import {
  authPasswordPath,
  authSignoutPath,
  computerBrowserActionPath,
  computerControlPath,
  computerScreenPath,
  computersPath,
  hostMigrationMovePath,
  machineBrowserEnsurePath,
  machineDesktopInstallPath,
  machineOwnBrowserCheckPath,
  machineEnrollConfirmPath,
  machineEnrollmentRejectPath,
  machineEnrollmentsPath,
  machinePath,
  machinePtySessionPath,
  machinePtyTokenPath,
  remoteDevicePath,
  remoteLanHostsPath,
  remotePairingPath,
  remotePairPath,
  remoteRoutesPath,
  remoteTailnetJobsPath,
  remoteTailnetPeersPath,
  remoteTailscalePath,
} from "../../../../packages/shared/src/protocol/client-api/index";
import type {
  PendingMachineEnrollment,
  CairnMachine,
  ComputerRecord,
  ComputerScreenResponse,
  HostConfig,
  PtyTokenResponse,
} from "./types";
import { hostLabel, normalizeServerUrl, signInFailure, unreachable, type SignInWay } from "../lib/sign-in";
import { t } from "../i18n";
import { cairnFetch, nshApiClient } from "./http";

async function requestDevice(
  way: SignInWay,
  serverUrl: string,
  path: string,
  body: unknown,
): Promise<HostConfig> {
  const url = normalizeServerUrl(serverUrl);
  if (!url) throw new Error(t("apiAuth.enterServerUrl"));
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "x-cairn-browser-auth": "1" },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error(unreachable(url));
  });
  const data = (await res.json().catch(() => null)) as
    | { token?: string; deviceId?: string; environmentId?: string; code?: string }
    | null;
  if (!res.ok) throw new Error(signInFailure(way, res.status, data?.code ?? null, url));
  if (!data?.token) throw new Error(t("apiAuth.notCairnServer", { host: hostLabel(url) }));
  return {
    id: data.deviceId ?? url,
    name: url,
    url,
    token: data.token,
    source: "paired",
    deviceId: data.deviceId,
    environmentId: data.environmentId,
  };
}

export function pairWithCode(serverUrl: string, code: string, deviceName: string): Promise<HostConfig> {
  return requestDevice("code", serverUrl, remotePairPath(), { code: code.trim(), name: deviceName });
}

export function signInWithPassword(serverUrl: string, password: string, deviceName: string): Promise<HostConfig> {
  return requestDevice("password", serverUrl, authPasswordPath(), { password, deviceName });
}

export async function signInWithToken(serverUrl: string, token: string): Promise<HostConfig> {
  const url = normalizeServerUrl(serverUrl);
  if (!url) throw new Error(t("apiAuth.enterServerUrl"));
  const secret = token.trim();
  const res = await fetch(`${url}/api/bootstrap`, {
    headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" },
  }).catch(() => {
    throw new Error(unreachable(url));
  });
  if (!res.ok) throw new Error(signInFailure("token", res.status, null, url));
  return { id: "manual", name: url, url, token: secret, source: "manual" };
}

export interface HostContent {
  projects: number;
  messages: number;
  tasks: number;
}

export type MoveHostBootstrapTransport = "tailscale" | "ssh";

export interface MoveHostLitestreamConfig {
  bucket: string;
  path?: string;
  endpoint?: string;
  region?: string;
}

export interface MoveHostBootstrapTarget {
  transport: MoveHostBootstrapTransport;
  target: string;
  loginUser?: string;
  port?: number;
  hostKeys?: string[];
  litestream?: MoveHostLitestreamConfig;
}

export interface MoveHostOptions {
  replace?: boolean;
  enrollLocalRunner?: boolean;
  enrollTargetRunner?: boolean;
  targetMachineId?: string;
  targetRunnerName?: string;
  repointOtherRunners?: boolean;
  bootstrapTarget?: MoveHostBootstrapTarget;
  compactLocalBackup?: boolean;
  deleteLocalAfterVerified?: boolean;
}

export interface MoveHostLocalBackup {
  path: string;
  bytes: number;
  sha256: string;
}

export interface MoveHostLitestreamStatus {
  enabled: boolean;
  bucket?: string;
  restoreDrillTimer: string;
  recoveryCommand: string;
}

export interface MoveHostRepointedRunner {
  sourceMachineId: string;
  name: string;
  machineId: string;
  delivered: boolean;
}

export interface MoveHostResult {
  moved: boolean;
  reason?: "target_has_data";
  counts: Partial<HostContent>;
  bootstrapped?: boolean;
  targetOrigin?: string;
  healthVerified?: boolean;
  localBackup?: MoveHostLocalBackup;
  localDataDeleted?: boolean;
  litestream?: MoveHostLitestreamStatus;
  targetRunnerBootstrapped?: boolean;
  targetRunnerError?: string;
  repointedRunners?: MoveHostRepointedRunner[];
}

export function moveHostData(
  from: HostConfig,
  to: Pick<HostConfig, "url" | "token">,
  optionsOrReplace: boolean | MoveHostOptions = false,
): Promise<MoveHostResult> {
  const opts: MoveHostOptions = typeof optionsOrReplace === "boolean" ? { replace: optionsOrReplace } : optionsOrReplace;
  const body: Record<string, unknown> = {
    targetOrigin: to.url,
    enrollLocalRunner: opts.enrollLocalRunner ?? true,
  };
  if (to.token) body.targetAuthToken = to.token;
  if (opts.replace) body.replaceTargetData = true;
  if (opts.enrollTargetRunner !== undefined) body.enrollTargetRunner = opts.enrollTargetRunner;
  if (opts.targetMachineId) body.targetMachineId = opts.targetMachineId;
  if (opts.targetRunnerName) body.targetRunnerName = opts.targetRunnerName;
  if (opts.repointOtherRunners !== undefined) body.repointOtherRunners = opts.repointOtherRunners;
  if (opts.bootstrapTarget) body.bootstrapTarget = opts.bootstrapTarget;
  if (opts.compactLocalBackup) body.compactLocalBackup = true;
  if (opts.deleteLocalAfterVerified) body.deleteLocalAfterVerified = true;
  return cairnFetch(from, hostMigrationMovePath(), {
    method: "POST",
    body,
  });
}

export async function signOutDevice(host: HostConfig): Promise<void> {
  await cairnFetch<void>(host, authSignoutPath(true), {
    method: "POST",
    headers: { [CAIRN_HEADERS.browserAuth]: "1" },
  });
}

export function issuePairingCode(
  host: HostConfig,
): Promise<{
  id: string;
  code: string;
  expiresAt: number;
  environmentId?: string;
  serverUrl?: string | null;
  routes?: { kind: "lan" | "tailnet"; url: string }[];
  hostPairingLink?: string | null;
  relayUrl?: string;
  roomId?: string;
  responderPublicKey?: string;
  pairingLink?: string;
  relayDisabled?: boolean;
}> {
  return cairnFetch(host, remotePairingPath(), { method: "POST" });
}

export function revokeDevice(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, remoteDevicePath(id), { method: "DELETE" });
}

export async function fetchPendingMachineEnrollments(
  host: HostConfig,
  teamId: string,
): Promise<PendingMachineEnrollment[]> {
  const data = await cairnFetch<{ enrollments?: PendingMachineEnrollment[] }>(
    host,
    machineEnrollmentsPath(teamId),
  );
  return Array.isArray(data.enrollments) ? data.enrollments : [];
}

export function confirmMachineEnrollment(
  host: HostConfig,
  input: { enrollId: string } | { code: string },
): Promise<{ machine: { id: string; name?: string } }> {
  return cairnFetch<{ machine: { id: string; name?: string } }>(host, machineEnrollConfirmPath(), {
    method: "POST",
    body: input,
  });
}

export async function rejectMachineEnrollment(
  host: HostConfig,
  teamId: string,
  enrollId: string,
): Promise<void> {
  await cairnFetch<void>(
    host,
    machineEnrollmentRejectPath(teamId, enrollId),
    { method: "POST" },
  );
}

export function patchMachine(
  host: HostConfig,
  machineId: string,
  body: { acceptsAutoDispatch?: boolean; name?: string; isDefault?: boolean },
): Promise<CairnMachine> {
  return cairnFetch<CairnMachine>(host, machinePath(machineId), {
    method: "PATCH",
    body,
  });
}

export function patchUserLocale(host: HostConfig, locale: "zh" | "en"): Promise<unknown> {
  return nshApiClient(host).user.patchMe({ locale });
}

export function deleteMachine(host: HostConfig, machineId: string): Promise<unknown> {
  return cairnFetch(host, machinePath(machineId), { method: "DELETE" });
}

export function openMachinePtyToken(
  host: HostConfig,
  machineId: string,
  opts?: { sessionKey?: string; cwd?: string; cols?: number; rows?: number },
): Promise<PtyTokenResponse> {
  return cairnFetch<PtyTokenResponse>(host, machinePtyTokenPath(machineId), {
    method: "POST",
    body: {
      sessionKey: opts?.sessionKey ?? "nsh-main",
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.cols ? { cols: opts.cols } : {}),
      ...(opts?.rows ? { rows: opts.rows } : {}),
    },
  });
}

export function closeMachinePty(
  host: HostConfig,
  machineId: string,
  sessionKey: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    machinePtySessionPath(machineId, sessionKey),
    { method: "DELETE" },
  );
}

export async function connectMachinePty(
  host: HostConfig,
  ptyInfo: PtyTokenResponse,
  handlers: {
    onData: (chunk: string) => void;
    onReady?: () => void;
    onClose?: (info: string) => void;
  },
): Promise<{
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}> {
  const cleanOrigin = host.url.replace(/\/+$/, "");
  const wsBase = cleanOrigin.replace(/^http/i, "ws");
  const sep = ptyInfo.wsPath.includes("?") ? "&" : "?";
  const wsUrl = `${wsBase}${ptyInfo.wsPath}${sep}token=${encodeURIComponent(ptyInfo.token)}`;
  const conn = await wsConnect(wsUrl, {
    headers: {
      Origin: cleanOrigin,
      Authorization: `Bearer ${host.token}`,
    },
  });
  let closed = false;
  const decoder = new TextDecoder();

  void (async () => {
    try {
      while (!closed) {
        const frame = await conn.read();
        if (frame === null || closed) break;
        if (typeof frame === "string") {
          if (frame.startsWith("{") && frame.endsWith("}")) {
            try {
              const ev = JSON.parse(frame) as { type?: string; code?: number };
              if (ev.type === "ready") {
                handlers.onReady?.();
                continue;
              }
              if (ev.type === "exit") {
                handlers.onClose?.(`exit code=${ev.code ?? 0}`);
                break;
              }
              if (ev.type === "pong") continue;
            } catch {
            }
          }
          handlers.onData(frame);
        } else {
          handlers.onData(decoder.decode(frame, { stream: true }));
        }
      }
    } catch (err) {
      if (!closed) {
        handlers.onClose?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!closed) {
        closed = true;
        handlers.onClose?.("closed");
      }
    }
  })();

  return {
    write: (data: string) => {
      if (closed) return;
      void conn.write(data).catch(() => {});
    },
    resize: (cols: number, rows: number) => {
      if (closed) return;
      void conn.write(JSON.stringify({ type: "resize", cols, rows })).catch(() => {});
    },
    close: () => {
      if (closed) return;
      closed = true;
      void conn.write(JSON.stringify({ type: "close" })).catch(() => {});
      void conn.close().catch(() => {});
    },
  };
}

export async function fetchComputers(host: HostConfig): Promise<ComputerRecord[]> {
  const data = await cairnFetch<{ computers?: ComputerRecord[] } | ComputerRecord[]>(
    host,
    computersPath(),
  );
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.computers) ? data.computers : [];
}

export function ensureMachineBrowser(
  host: HostConfig,
  teamId: string,
  machineId: string,
): Promise<{ computer: ComputerRecord; created: boolean }> {
  return cairnFetch<{ computer: ComputerRecord; created: boolean }>(
    host,
    machineBrowserEnsurePath(teamId, machineId),
    { method: "POST", body: {} },
  );
}

export function openComputerScreen(
  host: HostConfig,
  teamId: string,
  computerId: string,
  kind: ComputerScreenResponse["kind"],
  leaseId?: string,
): Promise<ComputerScreenResponse> {
  return cairnFetch<ComputerScreenResponse>(
    host,
    computerScreenPath(teamId, computerId),
    { method: "POST", body: leaseId ? { kind, leaseId } : { kind } },
  );
}

export function acquireComputerControl(
  host: HostConfig,
  teamId: string,
  computerId: string,
): Promise<{ leaseId: string; expiresAt: number }> {
  return cairnFetch(
    host,
    computerControlPath(teamId, computerId),
    { method: "POST", body: {} },
  );
}

export function renewComputerControl(
  host: HostConfig,
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    computerControlPath(teamId, computerId),
    { method: "PATCH", body: { leaseId } },
  );
}

export function releaseComputerControl(
  host: HostConfig,
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<unknown> {
  return cairnFetch(
    host,
    computerControlPath(teamId, computerId),
    { method: "DELETE", body: { leaseId } },
  );
}

export function sendBrowserAction(
  host: HostConfig,
  teamId: string,
  computerId: string,
  action: { action: "open" | "back" | "forward" | "reload" | "tab_new" | "tab_select" | "tab_close"; url?: string; target?: string },
): Promise<{ ok: boolean }> {
  return cairnFetch<{ ok: boolean }>(
    host,
    computerBrowserActionPath(teamId, computerId),
    { method: "POST", body: action },
  );
}

export async function fetchRunnerInstallRoutes(host: HostConfig): Promise<{
  tailscale: { state?: string; url?: string | null } | null;
  routes: { kind: "lan" | "tailnet"; url: string }[];
}> {
  const [tailscale, routesRes] = await Promise.all([
    cairnFetch<{ state?: string; url?: string | null }>(host, remoteTailscalePath()).catch(() => null),
    cairnFetch<{ routes?: { kind: "lan" | "tailnet"; url: string }[] }>(host, remoteRoutesPath()).catch(() => null),
  ]);
  return {
    tailscale,
    routes: Array.isArray(routesRes?.routes) ? routesRes.routes : [],
  };
}

export interface TailnetPeerInfo {
  id: string;
  name: string;
  os: string;
  address?: string | null;
  readiness: "ready" | "needs-ssh" | "offline" | "unsupported";
  reason?: string;
  lastSeen?: number | null;
  enrolledMachineId: string | null;
}

export interface TailnetBootstrapJobInfo {
  id: string;
  peerId: string;
  status: string;
  step: string;
  message?: string | null;
  consentUrl?: string | null;
}

export interface TailnetDiscoveryResult {
  state: string;
  peers: TailnetPeerInfo[];
  jobs: TailnetBootstrapJobInfo[];
}

export interface LanHostInfo {
  instanceId: string;
  hostName: string;
  url: string;
}

export async function fetchTailnetPeers(host: HostConfig): Promise<TailnetDiscoveryResult> {
  const res = await cairnFetch<{
    state?: string;
    peers?: TailnetPeerInfo[];
    jobs?: TailnetBootstrapJobInfo[];
  }>(host, remoteTailnetPeersPath());
  return {
    state: typeof res?.state === "string" ? res.state : "unknown",
    peers: Array.isArray(res?.peers) ? res.peers : [],
    jobs: Array.isArray(res?.jobs) ? res.jobs : [],
  };
}

export async function startTailnetBootstrapJob(
  host: HostConfig,
  body: { peerId: string; loginUser?: string },
): Promise<TailnetBootstrapJobInfo> {
  return cairnFetch<TailnetBootstrapJobInfo>(host, remoteTailnetJobsPath(), {
    method: "POST",
    body,
  });
}

export async function fetchLanHosts(host: HostConfig): Promise<LanHostInfo[]> {
  const res = await cairnFetch<{ hosts?: LanHostInfo[] }>(host, remoteLanHostsPath()).catch(() => null);
  return Array.isArray(res?.hosts) ? res.hosts : [];
}

export interface MacPermissionStatus {
  checked: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  cuaInstalled: boolean;
}

const DRIVER_STATUS =
  'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec cua-driver permissions status --json';

export async function checkMacPermissions(): Promise<MacPermissionStatus> {
  if (!isPlatformCapabilityNative("macos_cua_permissions", currentPlatformOs())) return { checked: true, accessibility: false, screenRecording: false, cuaInstalled: false };
  const out = await run("/bin/zsh", ["-c", DRIVER_STATUS], { timeoutMs: 6000 }).catch(() => null);
  try {
    const status = JSON.parse(out?.stdout ?? "") as { accessibility?: boolean; screen_recording?: boolean };
    return {
      checked: true,
      accessibility: status.accessibility === true,
      screenRecording: status.screen_recording === true,
      cuaInstalled: true,
    };
  } catch {
    return { checked: true, accessibility: false, screenRecording: false, cuaInstalled: false };
  }
}

export async function installMachineDesktop(host: HostConfig, machineId: string): Promise<{ ok: true }> {
  return cairnFetch<{ ok: true }>(host, machineDesktopInstallPath(machineId), {
    method: "POST",
  });
}

export async function checkMachineOwnBrowser(host: HostConfig, machineId: string): Promise<{ ok: true }> {
  return cairnFetch<{ ok: true }>(host, machineOwnBrowserCheckPath(machineId), {
    method: "POST",
  });
}

export async function openMacPermissionPane(
  pane: "accessibility" | "screen" | "notifications" | "privacy",
): Promise<boolean> {
  if (!isPlatformCapabilityNative("macos_cua_permissions", currentPlatformOs())) return false;
  const urls: Record<typeof pane, string> = {
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    notifications: `x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${appInfo().id}`,
    privacy: "x-apple.systempreferences:com.apple.preference.security?Privacy",
  };
  try {
    const res = await openUrl(urls[pane]);
    return res.opened;
  } catch {
    return false;
  }
}

