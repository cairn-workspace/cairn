import { openUrl } from "nsh";
import { run } from "process";
import { connect as wsConnect } from "websocket";
import type {
  PendingMachineEnrollment,
  CairnMachine,
  ComputerRecord,
  ComputerScreenResponse,
  HostConfig,
  PtyTokenResponse,
} from "./types";
import { cairnFetch } from "./http";

export async function pairWithCode(
  serverUrl: string,
  code: string,
  deviceName = "Cairn macOS (Native)",
): Promise<HostConfig> {
  const cleanUrl = serverUrl.trim().replace(/\/+$/, "");
  if (!cleanUrl) throw new Error("请输入服务器地址");
  const res = await fetch(`${cleanUrl}/api/remote/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ code: code.trim(), name: deviceName }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`配对失败 HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const data = (await res.json()) as {
    token: string;
    deviceId?: string;
    environmentId?: string;
  };
  if (!data.token) throw new Error("服务端未返回设备令牌");
  return {
    id: data.deviceId ?? cleanUrl,
    name: cleanUrl,
    url: cleanUrl,
    token: data.token,
    source: "paired",
    deviceId: data.deviceId,
    environmentId: data.environmentId,
  };
}

export async function signInWithPassword(
  serverUrl: string,
  password: string,
  deviceName = "Cairn macOS",
): Promise<HostConfig> {
  const cleanUrl = serverUrl.trim().replace(/\/+$/, "");
  if (!cleanUrl) throw new Error("Server URL is required");
  if (!password) throw new Error("Password is required");
  const res = await fetch(`${cleanUrl}/api/auth/password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ password, deviceName: deviceName.trim() || "Cairn macOS" }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let detail = errText.slice(0, 140);
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (typeof parsed.error === "string" && parsed.error.length > 0) detail = parsed.error;
    } catch {
    }
    throw new Error(`Sign-in failed HTTP ${res.status}: ${detail || res.statusText}`);
  }
  const data = (await res.json()) as { token?: string; deviceId?: string };
  if (!data.token) throw new Error("Server did not return a device token");
  return {
    id: data.deviceId ?? cleanUrl,
    name: cleanUrl,
    url: cleanUrl,
    token: data.token,
    source: "paired",
    deviceId: data.deviceId,
  };
}

export async function signOutDevice(host: HostConfig): Promise<void> {
  await cairnFetch<void>(host, "/api/auth/signout?revokeDevice=1", {
    method: "POST",
    headers: { "x-cairn-browser-auth": "1" },
  });
}

export function issuePairingCode(host: HostConfig): Promise<{ id: string; code: string; expiresAt: number }> {
  return cairnFetch(host, "/api/remote/pairing", { method: "POST" });
}

export function revokeDevice(host: HostConfig, id: string): Promise<unknown> {
  return cairnFetch(host, `/api/remote/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function fetchPendingMachineEnrollments(
  host: HostConfig,
  teamId: string,
): Promise<PendingMachineEnrollment[]> {
  const data = await cairnFetch<{ enrollments?: PendingMachineEnrollment[] }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/machine-enrollments`,
  );
  return Array.isArray(data.enrollments) ? data.enrollments : [];
}

export function confirmMachineEnrollment(
  host: HostConfig,
  input: { enrollId: string } | { code: string },
): Promise<{ machine: { id: string; name?: string } }> {
  return cairnFetch<{ machine: { id: string; name?: string } }>(host, "/api/machine/enroll/confirm", {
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
    `/api/teams/${encodeURIComponent(teamId)}/machine-enrollments/${encodeURIComponent(enrollId)}/reject`,
    { method: "POST" },
  );
}

export async function fetchSelfMachineId(host: HostConfig, teamId: string): Promise<string | null> {
  const res = await cairnFetch<{ machineId?: string | null }>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/machines/self`,
  );
  return res?.machineId ?? null;
}

export function patchMachine(
  host: HostConfig,
  machineId: string,
  body: { acceptsAutoDispatch?: boolean; name?: string; isDefault?: boolean },
): Promise<CairnMachine> {
  return cairnFetch<CairnMachine>(host, `/api/machines/${encodeURIComponent(machineId)}`, {
    method: "PATCH",
    body,
  });
}

export function deleteMachine(host: HostConfig, machineId: string): Promise<unknown> {
  return cairnFetch(host, `/api/machines/${encodeURIComponent(machineId)}`, { method: "DELETE" });
}

export function openMachinePtyToken(
  host: HostConfig,
  machineId: string,
  opts?: { sessionKey?: string; cwd?: string; cols?: number; rows?: number },
): Promise<PtyTokenResponse> {
  return cairnFetch<PtyTokenResponse>(host, `/api/machines/${encodeURIComponent(machineId)}/pty-token`, {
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
    `/api/machines/${encodeURIComponent(machineId)}/pty/${encodeURIComponent(sessionKey)}`,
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
    "/api/computers",
  );
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.computers) ? data.computers : [];
}

export function openComputerScreen(
  host: HostConfig,
  teamId: string,
  computerId: string,
  kind: "view" | "control" = "view",
  leaseId?: string,
): Promise<ComputerScreenResponse> {
  return cairnFetch<ComputerScreenResponse>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/screen`,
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
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/control`,
    { method: "POST", body: {} },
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
    `/api/teams/${encodeURIComponent(teamId)}/computers/${encodeURIComponent(computerId)}/control`,
    { method: "DELETE", body: { leaseId } },
  );
}

export async function fetchRunnerInstallRoutes(host: HostConfig): Promise<{
  tailscale: { state?: string; url?: string | null } | null;
  routes: { kind: "lan" | "tailnet"; url: string }[];
}> {
  const [tailscale, routesRes] = await Promise.all([
    cairnFetch<{ state?: string; url?: string | null }>(host, "/api/remote/tailscale").catch(() => null),
    cairnFetch<{ routes?: { kind: "lan" | "tailnet"; url: string }[] }>(host, "/api/remote/routes").catch(() => null),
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
  readiness: "ready" | "needs-ssh" | "offline" | "unsupported";
  reason?: string;
  lastSeen?: number | null;
  enrolledMachineId: string | null;
}

export interface TailnetDiscoveryResult {
  state: string;
  peers: TailnetPeerInfo[];
}

export interface LanHostInfo {
  instanceId: string;
  hostName: string;
  url: string;
}

export async function fetchTailnetPeers(host: HostConfig): Promise<TailnetDiscoveryResult> {
  const res = await cairnFetch<{ state?: string; peers?: TailnetPeerInfo[] }>(host, "/api/remote/tailnet/peers");
  return {
    state: typeof res?.state === "string" ? res.state : "unknown",
    peers: Array.isArray(res?.peers) ? res.peers : [],
  };
}

export async function startTailnetBootstrapJob(
  host: HostConfig,
  body: { peerId: string; loginUser?: string },
): Promise<{ id?: string; status?: string }> {
  return cairnFetch<{ id?: string; status?: string }>(host, "/api/remote/tailnet/jobs", {
    method: "POST",
    body,
  });
}

export async function fetchLanHosts(host: HostConfig): Promise<LanHostInfo[]> {
  const res = await cairnFetch<{ hosts?: LanHostInfo[] }>(host, "/api/remote/lan/hosts").catch(() => null);
  return Array.isArray(res?.hosts) ? res.hosts : [];
}

export interface MacPermissionStatus {
  checked: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  cuaInstalled: boolean;
  error?: string;
}

export async function checkMacPermissions(): Promise<MacPermissionStatus> {
  const candidates = ["/Users/ian/.local/bin/cua-driver", "cua-driver"];
  for (const bin of candidates) {
    try {
      const out = await run(bin, ["permissions", "status"], { timeoutMs: 6000 });
      const text = `${out.stdout}\n${out.stderr}`;
      const accOn = /Accessibility[^:\n]*:\s*.*on/i.test(text) || /Accessibility.*✅/i.test(text);
      const scrOn = /Screen Recording[^:\n]*:\s*.*on/i.test(text) || /Screen Recording.*✅/i.test(text);
      return {
        checked: true,
        accessibility: accOn,
        screenRecording: scrOn,
        cuaInstalled: true,
      };
    } catch {
    }
  }
  return {
    checked: true,
    accessibility: false,
    screenRecording: false,
    cuaInstalled: false,
    error: "未检测到本机 cua-driver",
  };
}

export async function openMacPermissionPane(
  pane: "accessibility" | "screen" | "notifications",
): Promise<boolean> {
  const urls: Record<typeof pane, string> = {
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
  };
  try {
    const res = await openUrl(urls[pane]);
    return res.opened;
  } catch {
    return false;
  }
}

